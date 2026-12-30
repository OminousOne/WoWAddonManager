import { initNotifications, pollNotifications } from './notifications.mjs';
import { initRefresh, planRefresh, refreshRepository } from './reconcile.mjs';
import { evaluateReleases } from './evidence.mjs';
import { catalogProjects, publish, remove } from './store.mjs';
import { approvedIndex } from './registry.mjs';

export function initWorker(db) {
  initNotifications(db);
  initRefresh(db);
}

// Revocation precedes GitHub I/O: a deleted/metadata-only review record must
// withdraw authority even when GitHub and the notification poll are unavailable.
function enforceRegistry(db, registry) {
  for (const indexed of catalogProjects(db)) {
    const review = registry.get(indexed.id);
    if (!review || indexed.repoUrl !== review.repoUrl) {
      remove(db, indexed.id);
    } else if (review.policy === 'metadata-only' && indexed.policy !== 'metadata-only') {
      publish(db, { ...review, releases: indexed.releases }); // Store projects assets to [].
    }
  }
  const erase = db.prepare('DELETE FROM notification_queue WHERE repo_id=? AND revision=?');
  for (const queued of db.prepare('SELECT repo_id, revision FROM notification_queue').all()) {
    if (!registry.has(queued.repo_id)) erase.run(queued.repo_id, queued.revision);
  }
}

// No transport or scheduler is installed by the executable. Test callers provide
// separate notification/API/asset capabilities and explicitly reviewed repositories.
// Call serially; a live runner will need a shared rate budget and a lease.
export async function runCycle(db, { registry, notifications, releases, readAsset, now, activeIds }) {
  registry = approvedIndex([...registry.values()]);
  enforceRegistry(db, registry);
  const notification = notifications ? await pollNotifications(db, {
    request: notifications, now, approvedIds: new Set(registry.keys()),
  }) : { status: 'disabled' };
  const job = planRefresh(db, registry, now, activeIds);
  const refresh = job ? await refreshRepository(db, {
    registry, job, request: releases, now, activeIds, publish, remove,
    evaluate: (project, rows) => evaluateReleases(project, rows, project.policy === 'approved' ? readAsset : undefined),
  }) : { status: 'idle' };
  return { notification, refresh };
}
