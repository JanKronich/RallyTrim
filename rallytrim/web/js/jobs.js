// Background jobs of the server (detection, thumbnails, training, export): live feed + waiting for one job.
import {api, enc, sleep} from './util.js';

const jobs = new Map();
const listeners = new Set();
const emit = job => listeners.forEach(fn => fn(job, jobs));

export function onJobs(fn) { listeners.add(fn); fn(null, jobs); return () => listeners.delete(fn); }
export const activeJobs = () => [...jobs.values()].filter(j => j.state === 'queued' || j.state === 'running');

export function startJobFeed() {
  if (!window.EventSource) return;
  const es = new EventSource('/api/events'); // reconnects by itself, e.g. after the program was restarted
  es.addEventListener('snapshot', e => { jobs.clear(); JSON.parse(e.data).forEach(j => jobs.set(j.name, j)); emit(null); });
  es.onmessage = e => { const j = JSON.parse(e.data); jobs.set(j.name, j); emit(j); };
}

/** Poll one job until it is finished; onProgress(job) on every update. Resolves with the finished job. */
export async function waitJob(name, onProgress, interval = 800) {
  for (;;) {
    const j = await api(`/api/job/${enc(name)}`);
    if (j.state !== 'running' && j.state !== 'queued') return j;
    onProgress?.(j);
    await sleep(interval);
  }
}

export const pct = j => j?.state === 'running' ? `${Math.round((j.progress?.frac || 0) * 100)} %` : 'wartet';
