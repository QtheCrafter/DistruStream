/**
 * Returns true when an incoming stream payload timestamp should replace the
 * currently applied state. Rejects non-finite and negative timestamps as well
 * as strictly older payloads so delayed HTTP responses cannot overwrite fresher
 * Socket.IO updates. Equal timestamps are accepted so same-millisecond updates
 * are not dropped.
 */
export function isFresherServerTime(
  incomingServerTime: number,
  currentServerTime: number | null
): boolean {
  if (!Number.isFinite(incomingServerTime) || incomingServerTime < 0) {
    return false;
  }
  if (currentServerTime === null || !Number.isFinite(currentServerTime)) {
    return true;
  }
  return incomingServerTime >= currentServerTime;
}
