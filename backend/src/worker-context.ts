import { AsyncLocalStorage } from "node:async_hooks";

type WorkerExecutionContext = { waitUntil(promise: Promise<unknown>): void };
const contextStorage = new AsyncLocalStorage<WorkerExecutionContext>();

export function runWithWorkerExecutionContext<T>(context: WorkerExecutionContext, callback: () => Promise<T>): Promise<T> {
  return contextStorage.run(context, callback);
}

export function scheduleWorkerBackgroundTask(promise: Promise<unknown>): void {
  const context = contextStorage.getStore();
  if (context) {
    context.waitUntil(promise);
    return;
  }
  void promise.catch((error) => console.error("[Background task] Échec de la tâche différée.", error));
}
