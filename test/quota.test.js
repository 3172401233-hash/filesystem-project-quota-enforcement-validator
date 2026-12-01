import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QuotaEngine, validate } from '../src/engine.js';

const baseConfig = () => ({
  projects: {
    100: { blockHard: 16, inodeHard: 8 },
    200: { blockHard: 8, inodeHard: 8 },
  },
  inodes: [
    { ino: 1, type: 'dir', parent: null, project: 100 },
    { ino: 2, type: 'dir', parent: null, project: 200 },
  ],
});

test('directory inheritance: new inodes inherit parent project ID', () => {
  const engine = new QuotaEngine(baseConfig());
  engine.mkdir({ ino: 10, parent: 1 });
  engine.createFile({ ino: 11, parent: 10 });
  assert.equal(engine.inodes.get(10).project, 100);
  assert.equal(engine.inodes.get(11).project, 100);
  engine.write({ ino: 11, blocks: 4 });
  engine.allocate({ ino: 11 });
  const report = engine.finalize();
  assert.equal(report.usage[100].blocks, 4);
  assert.equal(report.usage[200].blocks, 0);
  assert.equal(report.misattributions.length, 0);
});

test('directory migration: rename moves subtree project and transfers usage', () => {
  const engine = new QuotaEngine(baseConfig());
  engine.mkdir({ ino: 10, parent: 1 });
  engine.createFile({ ino: 11, parent: 10 });
  engine.write({ ino: 11, blocks: 4 });
  engine.allocate({ ino: 11 });
  engine.rename({ ino: 10, newParent: 2 });
  assert.equal(engine.inodes.get(10).project, 200);
  assert.equal(engine.inodes.get(11).project, 200);
  const report = engine.finalize();
  assert.equal(report.usage[100].blocks, 0);
  assert.equal(report.usage[200].blocks, 4);
  assert.ok(report.transfers.some((t) => t.ino === 11 && t.from === 100 && t.to === 200));
});

test('delayed allocation after rename attributes blocks to the wrong project', () => {
  const engine = new QuotaEngine(baseConfig());
  engine.createFile({ ino: 11, parent: 1 });
  engine.write({ ino: 11, blocks: 4, thread: 't1' }); // checked against project 100
  engine.rename({ ino: 11, newParent: 2 }); // now belongs to project 200
  engine.allocate({ ino: 11 }); // charged to 200, checked against 100
  const report = engine.finalize();
  assert.equal(report.misattributions.length, 1);
  const m = report.misattributions[0];
  assert.equal(m.checkedProject, 100);
  assert.equal(m.chargedProject, 200);
  assert.equal(m.blocks, 4);
  assert.equal(report.usage[200].blocks, 4);
  assert.ok(report.fixes.some((f) => f.includes('allocation time')));
});

test('hard links keep single project attribution and never double-count', () => {
  const engine = new QuotaEngine(baseConfig());
  engine.createFile({ ino: 11, parent: 1 });
  engine.write({ ino: 11, blocks: 4 });
  engine.allocate({ ino: 11 });
  engine.link({ ino: 11, dir: 2 }); // link into project-200 directory
  const inode = engine.inodes.get(11);
  assert.equal(inode.nlink, 2);
  assert.equal(inode.project, 100); // project ID unchanged by hard link
  const report = engine.finalize();
  assert.equal(report.usage[100].blocks, 4);
  assert.equal(report.usage[200].blocks, 0);
  assert.equal(report.usage[100].inodes, 2); // root dir + file, no extra inode for the link
  assert.ok(report.fixes.some((f) => f.includes('double-count')));
});

test('quota rollback: allocation exceeding hard limit is rolled back', () => {
  const config = baseConfig();
  config.projects[200].blockHard = 3;
  const engine = new QuotaEngine(config);
  engine.createFile({ ino: 11, parent: 1 });
  engine.write({ ino: 11, blocks: 4 }); // checked against 100 (limit 16) -> accepted
  engine.rename({ ino: 11, newParent: 2 }); // project 200, hard limit 3
  engine.allocate({ ino: 11 }); // 4 > 3 -> rollback
  const report = engine.finalize();
  assert.equal(report.rollbacks.length, 1);
  assert.equal(report.rollbacks[0].project, 200);
  assert.equal(report.usage[200].blocks, 0); // charge reverted
  assert.ok(report.overQuota.some((o) => o.phase === 'allocate' && o.project === 200));
  assert.ok(report.fixes.some((f) => f.includes('rollback')));
});

test('write rejected at check time when project is already at hard limit', () => {
  const config = baseConfig();
  config.projects[100].blockHard = 2;
  const engine = new QuotaEngine(config);
  engine.createFile({ ino: 11, parent: 1 });
  engine.write({ ino: 11, blocks: 2 });
  engine.allocate({ ino: 11 });
  engine.write({ ino: 11, blocks: 1 }); // exceeds hard limit at check time
  const report = engine.finalize();
  assert.ok(report.writes.some((w) => !w.accepted));
  assert.ok(report.overQuota.some((o) => o.phase === 'write-check'));
  assert.equal(report.usage[100].blocks, 2);
});

test('concurrent writes: interleaved check/rename/allocate detected per thread', () => {
  const engine = new QuotaEngine(baseConfig());
  engine.createFile({ ino: 11, parent: 1 });
  // Two threads pass the quota check against project 100 before either flushes.
  engine.write({ ino: 11, blocks: 2, thread: 't1' });
  engine.write({ ino: 11, blocks: 3, thread: 't2' });
  engine.rename({ ino: 11, newParent: 2 }); // project changes mid-flight
  engine.allocate({ ino: 11 }); // both reservations flush against project 200
  const report = engine.finalize();
  assert.equal(report.misattributions.length, 2);
  assert.deepEqual(
    report.misattributions.map((m) => m.thread).sort(),
    ['t1', 't2'],
  );
  assert.equal(report.usage[200].blocks, 5);
  assert.equal(report.usage[100].blocks, 0);
  assert.ok(report.fixes.some((f) => f.includes('check/allocate race')));
});

test('concurrent writes to separate inodes in different projects stay isolated', () => {
  const engine = new QuotaEngine(baseConfig());
  engine.createFile({ ino: 11, parent: 1 });
  engine.createFile({ ino: 12, parent: 2 });
  engine.run([
    { type: 'write', ino: 11, blocks: 2, thread: 't1' },
    { type: 'write', ino: 12, blocks: 2, thread: 't2' },
    { type: 'allocate', ino: 12 },
    { type: 'allocate', ino: 11 },
  ]);
  const report = engine.finalize();
  assert.equal(report.usage[100].blocks, 2);
  assert.equal(report.usage[200].blocks, 2);
  assert.equal(report.misattributions.length, 0);
});

test('rename over-limit transfer is flagged but not blocked', () => {
  const config = baseConfig();
  config.projects[200].blockHard = 3;
  const engine = new QuotaEngine(config);
  engine.createFile({ ino: 11, parent: 1 });
  engine.write({ ino: 11, blocks: 4 });
  engine.allocate({ ino: 11 });
  engine.rename({ ino: 11, newParent: 2 });
  const report = engine.finalize();
  assert.ok(report.overQuota.some((o) => o.phase === 'rename-transfer' && o.project === 200));
  assert.equal(report.usage[200].blocks, 4); // usage still transferred
  assert.ok(report.fixes.some((f) => f.includes('quotacheck')));
});

test('validate() end-to-end with a scripted scenario', () => {
  const report = validate(
    {
      projects: { 100: { blockHard: 16 }, 200: { blockHard: 16 } },
      inodes: [
        { ino: 1, type: 'dir', parent: null, project: 100 },
        { ino: 2, type: 'dir', parent: null, project: 200 },
        { ino: 11, type: 'file', parent: 1 },
      ],
    },
    [
      { type: 'write', ino: 11, blocks: 4 },
      { type: 'rename', ino: 11, newParent: 2 },
      { type: 'allocate', ino: 11 },
    ],
  );
  assert.equal(report.misattributions.length, 1);
  assert.equal(report.usage[200].blocks, 4);
});
