import { AsyncLocalStorage } from "node:async_hooks";

type WorkerExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
  setHistoryQueuePending?: (pending: boolean, nextWakeAt?: number) => Promise<void>;
  canProcessHistoryQueue?: () => Promise<boolean>;
};
const contextStorage = new AsyncLocalStorage<WorkerExecutionContext>();

export function runWithWorkerExecutionContext<T>(context: WorkerExecutionContext, callback: () => Promise<T>): Promise<T> {
  return contextStorage.run(context, callback);
}

export async function setWorkerHistoryQueuePending(pending: boolean, nextWakeAt?: number): Promise<void> {
  const context = contextStorage.getStore();
  if (!context?.setHistoryQueuePending) return;
  await context.setHistoryQueuePending(pending, nextWakeAt);
}

export async function canProcessWorkerHistoryQueue(): Promise<boolean> {
  const context = contextStorage.getStore();
  if (!context?.canProcessHistoryQueue) return true;
  return context.canProcessHistoryQueue();
}

export function scheduleWorkerBackgroundTask(promise: Promise<unknown>): void {
  const context = contextStorage.getStore();
  if (context) {
    context.waitUntil(promise);
    return;
  }
  void promise.catch((error) => console.error("[Background task] Échec de la tâche différée.", error));
}
