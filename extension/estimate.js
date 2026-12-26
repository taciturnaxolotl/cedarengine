/** How long is left, in milliseconds, or null when there is nothing to judge by yet. */

/** A step's own pace once it has one, else however long it took last time. */
export function stepLeft(live, last, now) {
  if (live?.ended) return 0;
  const spent = live ? now - live.startedAt : 0;
  const done = (live?.done ?? 0) - (live?.base ?? 0);
  if (live?.left != null && done >= 40) return (live.left * spent) / done;
  return last?.ms ? Math.max(last.ms - spent, 0) : null;
}

/** The whole run: booklists go alongside photos and details, so only the longer side counts. */
export function runLeft(run, results, now) {
  const unknown = [];
  const total = (...steps) =>
    steps
      .filter((step) => run.steps.includes(step))
      .reduce((sum, step) => {
        const left = stepLeft(run.live[step], results[step], now);
        if (left == null) unknown.push(step);
        return sum + (left ?? 0);
      }, 0);
  const ms =
    total("directory", "catalog") + Math.max(total("booklists"), total("photos", "details"));
  return { ms, unknown };
}

export function duration(ms) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
