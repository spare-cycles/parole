// Rejects after `ms`, for racing against a call that might hang. `.unref()`'d so a pending timer
// never keeps the process alive; Promise.race attaches its own rejection handler to this promise
// (even when the other side wins the race first), so a late timeout firing is never an
// unhandledRejection.
//
// Lives in its own module rather than in eventBridge.ts (its original home) because
// attachmentTracker.ts needs it too, and importing it from eventBridge.ts would make the two
// modules mutually dependent -- EventBridge already constructs an AttachmentTracker.
export function timeoutAfter(ms: number): Promise<never> {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out after ${ms}ms`));
    }, ms);
    timer.unref();
  });
}
