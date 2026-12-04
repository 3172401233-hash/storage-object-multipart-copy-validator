# Multipart Copy 校验器（对象存储分片复制模拟）

> **重要声明：本项目不连接任何真实对象存储（S3、OSS、COS 等）。所有 bucket、对象、版本、ETag、Multipart Upload、part 与完成标记全部由 `lib/mock-store.js` 在 Node.js 进程内存中模拟，进程退出后数据消失。**

## 背景问题

对象存储的 Multipart Copy（`UploadPartCopy` + `CompleteMultipartUpload`）存在如下边界：

1. 复制期间源对象被覆盖，已上传 part 仍保留旧版本内容。
2. 若复制时没有固定源版本（versionId），part 可能来自不同源版本。
3. 各 part 单独看 ETag 都合法，但 `Complete` 会把它们拼接成一个**混合对象**。
4. part 复制可能出现瞬时失败，需要重试；重试必须重新校验源版本与 range ETag。
5. `Complete` 本身可能提交失败，需要依靠完成标记做幂等重试。

本项目用纯内存模拟复现这些情况，并计算：**可安全提交的 part、失效 part、混合对象描述与恢复顺序**。

## 环境

- Node.js `24.16.0`（`engines` 字段已约束，零第三方依赖）
- 测试运行器：内置 `node:test` + `node:assert/strict`

```bash
node -v          # 期望 v24.16.0
node --test      # 运行全部测试
npm run demo     # 运行模拟演示
```

## 目录结构

| 路径 | 职责 |
| --- | --- |
| `lib/mock-store.js` | 内存模拟版本化对象存储、range 读取、Multipart Upload、模拟 ETag（MD5 规则） |
| `lib/planner.js` | 纯函数规划器：输入源版本/ETag/part range/覆盖事件，输出安全 part、失效 part、混合对象与恢复顺序 |
| `lib/multipart-copy.js` | 复制协调器：固定源版本、part 重试、verify、recover、Complete 幂等与混合对象防护 |
| `lib/errors.js` | 模拟错误类型 |
| `test/multipart-copy.test.js` | `node --test` 测试 |
| `examples/demo.js` | 端到端模拟演示 |

## 核心输入与输出

协调器接收的输入：

- 源对象 key、目标对象 key
- 源版本（`pinnedVersionId`，可显式传入或在 `start()` 时固定；`pinSourceVersion: false` 用于演示危险模式）
- part range（`{ start, end }`）与目标 part 编号
- 并发覆盖事件（通过 `recordOverwrite` 或 `fault.beforePartCopy` 注入确定性交错）
- 完成标记（`complete()` 返回的 marker，重复调用直接返回同一标记）

`verify()` 的输出：

```js
{
  safeToCommit: Boolean,
  committableParts: [1, 2],
  committableByteLength: Number,
  invalidatedParts: [{ targetPartNumber, reason, detail, range, ... }],
  mixedObject: { targetKey, partCount, partNumbers, byteLength, description } | null,
  recoverySteps: [{ action, targetPartNumber?, range?, detail }],
}
```

失效原因（`REASON`）：

- `source_version_missing`：固定的源版本已被永久删除
- `source_version_changed`：part 来源版本与固定版本不一致（混合对象风险）
- `etag_conflict`：part 内容 ETag 与固定版本同一 range 的期望 ETag 冲突
- `source_object_missing`：源对象整体被删除

恢复动作（`ACTION`）：

- `pin_source`：固定当前源版本后重建 Upload
- `recopy_part`：从固定版本重新复制单个 part
- `repin_and_recopy`：未固定版本模式下重新固定版本再复制
- `abort_upload`：源版本不可恢复时中止旧 Upload
- `complete`：全部校验通过后再提交

## 安全规则

1. **默认固定源版本**：`start()` 记录 `versionId`，后续所有 `copyPart` 都读取该版本；源对象覆盖不影响已固定版本。
2. **提交前强制 verify**：`complete()` 默认在存在失效 part 时抛出 `MixedObjectGuardError`；仅显式传入 `allowMixed: true` 才会生成混合对象（仅用于演示与测试）。
3. **part 级 ETag 校验**：verify 时从固定版本重新读取每个 range，计算期望 ETag 与已存 part ETag 比对。
4. **提交幂等**：`Complete` 失败后重试，若 Upload 已完成则直接返回原完成标记，不会重复生成对象版本。
5. **恢复顺序可执行**：`recover(plan)` 按 `recoverySteps` 顺序重传或中止重建，并再次 verify。

## 测试覆盖

`node --test` 共 8 个用例：

- 固定源版本后并发覆盖，旧版本保留 → 全部 part 仍可安全提交，目标内容与源版本逐字节一致
- 固定版本复制中混入新版本 part → 识别 `source_version_changed`，拒绝提交并从固定版本重传恢复
- 未固定源版本并发覆盖 → 强制 Complete 生成混合对象，输出完整恢复顺序
- part 瞬时失败（`PartCopyError`）→ 重试成功并保留尝试次数
- part ETag 冲突 → 仅失效冲突 part，重传后恢复
- 固定版本被永久删除 → 输出 `abort_upload` + 重新固定流程
- Complete 提交失败（`CommitFailedError`）→ 幂等重试成功，重复调用返回同一完成标记
- 纯规划器正常输入 → 直接返回安全提交计划

## 模拟语义说明

- 小对象 ETag 使用对象内容 MD5 十六进制；Multipart 完成标记的 ETag 使用“各 part MD5 拼接后再 MD5 + `-N`”的模拟规则。
- 覆盖源对象通过 `putObject` 生成新版本，旧版本默认保留；调用 `deleteObject` 才会模拟版本永久删除。
- 并发覆盖由故障注入钩子在 `copyPart` 之间同步触发，保证测试可重复、无真实竞态。
- 所有数据结构均为普通 Map/Buffer，不存在网络、磁盘或鉴权行为。
