/**
 * #1058: registers the cockpit's shell-only service worker (`/sw.js`), which makes the cockpit
 * installable and lets it open without a network. It registers only on a secure context (HTTPS,
 * or loopback during development), and never in demo mode: a demo cockpit removes any
 * registration this origin holds, so demo and real installs never share a shell.
 */

export interface ServiceWorkerHost {
  isSecureContext: boolean;
  serviceWorker?: Pick<ServiceWorkerContainer, 'register' | 'getRegistrations'>;
}

export type ServiceWorkerSync = 'registered' | 'removed' | 'skipped';

function defaultHost(): ServiceWorkerHost | undefined {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return undefined;
  return { isSecureContext: window.isSecureContext, serviceWorker: navigator.serviceWorker };
}

export async function syncCockpitServiceWorker(
  options: { demo: boolean },
  host: ServiceWorkerHost | undefined = defaultHost(),
): Promise<ServiceWorkerSync> {
  const container = host?.serviceWorker;
  if (!host || !container) return 'skipped';
  try {
    if (options.demo) {
      const registrations = await container.getRegistrations();
      await Promise.all(registrations.map((registration) => registration.unregister()));
      return registrations.length ? 'removed' : 'skipped';
    }
    if (!host.isSecureContext) return 'skipped';
    await container.register('/sw.js', { scope: '/', updateViaCache: 'none' });
    return 'registered';
  } catch {
    // The cockpit works the same without its shell; a failed registration changes nothing else.
    return 'skipped';
  }
}
