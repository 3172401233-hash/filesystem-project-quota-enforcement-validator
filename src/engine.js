// Simulated project-quota attribution engine.
//
// All filesystem state (inodes, directory trees, project IDs, block and inode
// counters, delayed-allocation queues, rename events) is simulated in memory.
// No real filesystem, ioctl, or quota syscall is touched.

export class QuotaError extends Error {}

let reservationSeq = 0;

export class QuotaEngine {
  #fixSet;

  /**
   * @param {object} config
   * @param {Object<string, {blockSoft?:number, blockHard?:number, inodeSoft?:number, inodeHard?:number}>} config.projects
   * @param {Array<{ino:number, type:'file'|'dir', parent:number|null, project?:number}>} config.inodes
   */
  constructor(config) {
    this.limits = new Map();
    this.usage = new Map();
    for (const [id, lim] of Object.entries(config.projects ?? {})) {
      const pid = Number(id);
      this.limits.set(pid, {
        blockSoft: lim.blockSoft ?? Infinity,
        blockHard: lim.blockHard ?? Infinity,
        inodeSoft: lim.inodeSoft ?? Infinity,
        inodeHard: lim.inodeHard ?? Infinity,
      });
      this.usage.set(pid, { blocks: 0, inodes: 0 });
    }

    this.inodes = new Map();
    for (const spec of config.inodes ?? []) {
      this.#createInode(spec);
    }

    this.report = {
      writes: [],
      misattributions: [],
      overQuota: [],
      rollbacks: [],
      transfers: [],
      fixes: [],
    };
    this.#fixSet = new Set();
  }

  #createInode({ ino, type, parent = null, project = undefined }) {
    if (this.inodes.has(ino)) throw new QuotaError(`duplicate inode ${ino}`);
    let resolved = project;
    if (resolved === undefined && parent !== null) {
      const p = this.inodes.get(parent);
      if (!p) throw new QuotaError(`parent ${parent} not found for inode ${ino}`);
      resolved = p.project; // directory project-ID inheritance at creation
    }
    if (resolved === undefined) resolved = 0;
    const inode = {
      ino,
      type,
      parent,
      project: resolved,
      blocks: 0,
      nlink: 1,
      children: new Set(),
      links: parent !== null ? [parent] : [],
      delalloc: [],
    };
    this.inodes.set(ino, inode);
    if (parent !== null) this.inodes.get(parent).children.add(ino);
    this.#charge(resolved, { inodes: 1 });
    return inode;
  }

  #usageOf(project) {
    if (!this.usage.has(project)) this.usage.set(project, { blocks: 0, inodes: 0 });
    return this.usage.get(project);
  }

  #charge(project, { blocks = 0, inodes = 0 }) {
    const u = this.#usageOf(project);
    u.blocks += blocks;
    u.inodes += inodes;
  }

  #uncharge(project, { blocks = 0, inodes = 0 }) {
    const u = this.#usageOf(project);
    u.blocks -= blocks;
    u.inodes -= inodes;
  }

  #limitOf(project) {
    return (
      this.limits.get(project) ?? {
        blockSoft: Infinity,
        blockHard: Infinity,
        inodeSoft: Infinity,
        inodeHard: Infinity,
      }
    );
  }

  #addFix(fix) {
    if (!this.#fixSet.has(fix)) {
      this.#fixSet.add(fix);
      this.report.fixes.push(fix);
    }
  }

  /**
   * Quota check happens at write time against the inode's *current* project.
   * With delayed allocation the blocks are only reserved here; the actual
   * charge happens at allocate/flush time, when the owning project may have
   * changed (rename, directory migration).
   */
  write({ ino, blocks, thread = 'main' }) {
    const inode = this.#mustGet(ino);
    const projectAtCheck = inode.project;
    const lim = this.#limitOf(projectAtCheck);
    const u = this.#usageOf(projectAtCheck);
    const ok = u.blocks + blocks <= lim.blockHard;
    const reservation = {
      id: ++reservationSeq,
      ino,
      blocks,
      thread,
      projectAtCheck,
      status: ok ? 'pending' : 'rejected',
    };
    if (ok) {
      inode.delalloc.push(reservation);
    } else {
      this.report.overQuota.push({
        phase: 'write-check',
        project: projectAtCheck,
        ino,
        blocks,
        used: u.blocks,
        hard: lim.blockHard,
        thread,
      });
      this.#addFix(
        `write-check: project ${projectAtCheck} hard limit reached; reject write for inode ${ino} with EDQUOT`,
      );
    }
    this.report.writes.push({
      ino,
      blocks,
      thread,
      checkedProject: projectAtCheck,
      accepted: ok,
      reservation: ok ? reservation.id : null,
    });
    return reservation;
  }

  /**
   * Flush delayed allocation for an inode. Blocks are charged to the project
   * the inode belongs to *now* — which may differ from the project checked at
   * write time. That gap is exactly where misattribution occurs.
   */
  allocate({ ino }) {
    const inode = this.#mustGet(ino);
    const flushed = [];
    for (const res of inode.delalloc) {
      if (res.status !== 'pending') continue;
      const projectAtAlloc = inode.project;
      if (projectAtAlloc !== res.projectAtCheck) {
        this.report.misattributions.push({
          ino,
          blocks: res.blocks,
          thread: res.thread,
          checkedProject: res.projectAtCheck,
          chargedProject: projectAtAlloc,
          cause: 'project changed between write check and delayed allocation',
        });
        this.#addFix(
          `re-check quota for inode ${ino} against project ${projectAtAlloc} at allocation time, not only at write time`,
        );
        this.#addFix(
          `transfer ${res.blocks} delayed block(s) of inode ${ino} from project ${res.projectAtCheck} accounting to project ${projectAtAlloc}`,
        );
      }
      const lim = this.#limitOf(projectAtAlloc);
      const u = this.#usageOf(projectAtAlloc);
      if (u.blocks + res.blocks > lim.blockHard) {
        // Quota rollback: the charge would exceed the hard limit, so the
        // allocation is rolled back and the write is failed retroactively.
        res.status = 'rolled-back';
        this.report.rollbacks.push({
          ino,
          blocks: res.blocks,
          thread: res.thread,
          project: projectAtAlloc,
          used: u.blocks,
          hard: lim.blockHard,
        });
        this.report.overQuota.push({
          phase: 'allocate',
          project: projectAtAlloc,
          ino,
          blocks: res.blocks,
          used: u.blocks,
          hard: lim.blockHard,
          thread: res.thread,
        });
        this.#addFix(
          `rollback delayed allocation of ${res.blocks} block(s) for inode ${ino}: project ${projectAtAlloc} would exceed hard limit`,
        );
        continue;
      }
      this.#charge(projectAtAlloc, { blocks: res.blocks });
      inode.blocks += res.blocks;
      res.status = 'allocated';
      res.chargedProject = projectAtAlloc;
      flushed.push(res);
    }
    inode.delalloc = inode.delalloc.filter((r) => r.status === 'pending');
    return flushed;
  }

  /**
   * Rename (move) an inode under a new parent directory. The inode — and, for
   * directories, the whole subtree — inherits the new parent's project ID.
   * Charged usage is transferred between projects; pending delayed
   * allocations keep their original check-time project, which is the source
   * of misattribution when they flush later.
   */
  rename({ ino, newParent }) {
    const inode = this.#mustGet(ino);
    const parent = this.#mustGet(newParent);
    if (parent.type !== 'dir') throw new QuotaError(`rename target ${newParent} is not a directory`);
    if (inode.parent !== null) this.inodes.get(inode.parent).children.delete(ino);
    inode.parent = newParent;
    parent.children.add(ino);
    inode.links = [newParent];
    this.#reproject(inode, parent.project);
  }

  #reproject(inode, newProject) {
    if (inode.project === newProject) return;
    const oldProject = inode.project;
    this.#uncharge(oldProject, { blocks: inode.blocks, inodes: 1 });
    this.#charge(newProject, { blocks: inode.blocks, inodes: 1 });
    this.report.transfers.push({
      ino: inode.ino,
      from: oldProject,
      to: newProject,
      blocks: inode.blocks,
    });
    inode.project = newProject;
    const lim = this.#limitOf(newProject);
    const u = this.#usageOf(newProject);
    if (u.blocks > lim.blockHard || u.inodes > lim.inodeHard) {
      this.report.overQuota.push({
        phase: 'rename-transfer',
        project: newProject,
        ino: inode.ino,
        blocks: inode.blocks,
        used: u.blocks,
        hard: lim.blockHard,
      });
      this.#addFix(
        `rename pushed project ${newProject} over its hard limit; flag for administrator (rename itself is not quota-blocked)`,
      );
    }
    if (inode.type === 'dir') {
      for (const childIno of inode.children) {
        this.#reproject(this.inodes.get(childIno), newProject);
      }
    }
  }

  /**
   * Hard link an inode into another directory. A hard link never changes the
   * inode's project ID and never charges an extra inode or blocks; charging
   * per link would double-count.
   */
  link({ ino, dir }) {
    const inode = this.#mustGet(ino);
    const parent = this.#mustGet(dir);
    if (parent.type !== 'dir') throw new QuotaError(`link target ${dir} is not a directory`);
    inode.nlink += 1;
    inode.links.push(dir);
    if (parent.project !== inode.project) {
      this.#addFix(
        `hard link of inode ${ino} into project ${parent.project} directory: keep charging project ${inode.project}; do not double-count blocks/inodes`,
      );
    }
    return inode;
  }

  mkdir({ ino, parent, project = undefined }) {
    return this.#createInode({ ino, type: 'dir', parent, project });
  }

  createFile({ ino, parent, project = undefined }) {
    return this.#createInode({ ino, type: 'file', parent, project });
  }

  #mustGet(ino) {
    const inode = this.inodes.get(ino);
    if (!inode) throw new QuotaError(`unknown inode ${ino}`);
    return inode;
  }

  /** Process a scripted event list (also used to model interleaved/concurrent writers). */
  run(events) {
    for (const ev of events) {
      switch (ev.type) {
        case 'write':
          this.write(ev);
          break;
        case 'allocate':
          this.allocate(ev);
          break;
        case 'rename':
          this.rename(ev);
          break;
        case 'link':
          this.link(ev);
          break;
        case 'mkdir':
          this.mkdir(ev);
          break;
        case 'create':
          this.createFile(ev);
          break;
        default:
          throw new QuotaError(`unknown event type: ${ev.type}`);
      }
    }
    return this.finalize();
  }

  finalize() {
    const usage = {};
    for (const [pid, u] of this.usage) {
      const lim = this.#limitOf(pid);
      usage[pid] = {
        blocks: u.blocks,
        inodes: u.inodes,
        blockHard: lim.blockHard === Infinity ? null : lim.blockHard,
        inodeHard: lim.inodeHard === Infinity ? null : lim.inodeHard,
        overBlockHard: u.blocks > lim.blockHard,
        overInodeHard: u.inodes > lim.inodeHard,
      };
      if (u.blocks > lim.blockHard || u.inodes > lim.inodeHard) {
        this.#addFix(`project ${pid} is over hard limit after all events; run quota recalculation (quotacheck)`);
      }
    }
    if (this.report.misattributions.length > 0) {
      this.#addFix('enable quota re-validation at delayed-allocation flush time to close the check/allocate race');
    }
    return { ...this.report, usage };
  }
}

export function validate(config, events) {
  const engine = new QuotaEngine(config);
  return engine.run(events);
}
