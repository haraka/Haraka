/** The part of a `ServiceWorkerContainer` the watch reads. */
export interface WorkerContainer {
  readonly controller: unknown
  addEventListener(type: 'controllerchange', listener: () => void): void
  removeEventListener(type: 'controllerchange', listener: () => void): void
}

/**
 * Calls `onUpdate` when a new service worker takes over a page it already had one for. The worker skips waiting, so the
 * takeover is the moment the server's build differs from the one the page runs. A page with no worker is installing
 * the first one: that also fires `controllerchange`, and is no update. Returns the cleanup.
 */
export function watchUpdates(container: WorkerContainer, onUpdate: () => void): () => void {
  let controlled = container.controller !== null
  const onChange = (): void => {
    if (controlled) onUpdate()
    controlled = true
  }
  container.addEventListener('controllerchange', onChange)
  return () => container.removeEventListener('controllerchange', onChange)
}
