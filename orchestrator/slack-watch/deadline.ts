export class DeadlineExceeded extends Error {}

export async function withDeadline<T>(
  signal: AbortSignal,
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
  controller = new AbortController(),
): Promise<T> {
  const bounded = AbortSignal.any([signal, controller.signal]);
  bounded.throwIfAborted();
  let rejectWait!: (reason: unknown) => void;
  const interrupted = new Promise<never>((_, reject) => { rejectWait = reject; });
  const interrupt = () => rejectWait(bounded.reason);
  bounded.addEventListener("abort", interrupt, { once: true });
  const timer = setTimeout(() => {
    const error = new DeadlineExceeded();
    rejectWait(error);
    controller.abort(error);
  }, ms);
  try {
    return await Promise.race([interrupted, Promise.resolve().then(() => {
      bounded.throwIfAborted();
      return run(bounded);
    })]);
  } finally {
    clearTimeout(timer);
    bounded.removeEventListener("abort", interrupt);
  }
}
