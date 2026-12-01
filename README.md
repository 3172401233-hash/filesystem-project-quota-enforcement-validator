# filesystem-project-quota-enforcement-validator

验证 project quota、inode 和延迟分配的配额归属计算。

> **重要说明：本仓库中所有文件系统状态均为模拟（simulated）。**
> inode、目录树、project ID、block/inode 计数器、延迟分配队列、rename/link
> 事件全部在内存中建模，不触碰任何真实文件系统、ioctl 或配额系统调用。

## 背景

文件系统启用 project quota 且目录继承 project ID 时，`rename` 和延迟分配
（delayed allocation）会在配额检查**之后**改变 inode 的归属项目：

1. 写入时按 inode 当前 project ID 做配额检查并保留 delalloc 预留；
2. `rename` 把 inode（或整个目录子树）迁移到另一个 project 的目录下；
3. 延迟分配 flush 时，块被计入**新的** project——写入成功却计入错误项目。

本工具模拟该流程，计算每次写入的配额归属，并输出错误归属、超额项目和修复动作。

## 输入

场景 JSON（见 `examples/scenario.json`）：

- `projects`：每个 project 的 `blockHard` / `blockSoft` / `inodeHard` / `inodeSoft` 限制
- `inodes`：初始 inode（`ino`、`type`、`parent`、`project`；缺省 `project` 时继承父目录）
- `events`：事件序列
  - `write`（`ino`、`blocks`、`thread`）— 写时配额检查 + delalloc 预留
  - `allocate`（`ino`）— flush 延迟分配，按**当前** project 计费
  - `rename`（`ino`、`newParent`）— 目录迁移，子树递归继承新 project ID，已计费用量随迁移转移
  - `link`（`ino`、`dir`）— 硬链接，不改变 project ID，不重复计费
  - `mkdir` / `create` — 创建目录/文件，继承父目录 project ID

## 输出

- `writes`：每次写入的检查时 project、是否接受、预留号
- `misattributions`：检查时 project 与计费时 project 不一致的错误归属
- `overQuota`：超额项目（`write-check` / `allocate` / `rename-transfer` 阶段）
- `rollbacks`：分配时超硬限制触发的配额回滚
- `transfers`：rename 引起的项目间用量转移
- `fixes`：修复动作（分配时重新校验、用量转移、回滚、quotacheck 等）
- `usage`：每个 project 最终的 block/inode 用量与超限标记

## 使用

```sh
node src/cli.js examples/scenario.json   # 运行模拟场景
npm test                                 # 等价于 node --test
```

## 测试

`node --test` 运行 `test/quota.test.js`，覆盖：

- 目录 project ID 继承
- 目录迁移（子树递归改属 + 用量转移）
- 延迟分配在 rename 后 flush 导致的错误归属
- 硬链接（不重复计费、不改变归属）
- 配额回滚（分配超硬限制）
- 并发写（多线程 check/rename/allocate 交错）
