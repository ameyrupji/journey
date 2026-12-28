import type { TimelineEvent } from '../api/types';

export type KV = Array<[string, string]>;

/**
 * Where a backend request ran, from the OpenTelemetry resource attributes ingest keeps on request spans: the release,
 * environment, container and image, host, runtime and revision. Empty for spans that carry none (child spans, old data).
 */
export function serviceInfo(e: TimelineEvent): KV {
  const a = e.attrs ?? {};
  const s = (k: string) => (typeof a[k] === 'string' && a[k] !== '' ? (a[k] as string) : undefined);
  const image = s('container.image.name') ? `${s('container.image.name')}${s('container.image.tag') ? `:${s('container.image.tag')}` : ''}` : undefined;
  const runtime = [s('process.runtime.name'), s('process.runtime.version')].filter(Boolean).join(' ');
  const host = [s('host.name'), s('host.arch')].filter(Boolean).join(' · ');
  const rows: Array<[string, string | undefined]> = [
    ['Release', s('service.version')],
    ['Environment', s('deployment.environment.name') ?? s('deployment.environment')],
    ['Container', s('container.name') ?? s('container.id')],
    ['Image', image],
    ['Pod', s('k8s.pod.name')],
    ['Namespace', s('k8s.namespace.name') ?? s('service.namespace')],
    ['Host', host || undefined],
    ['Runtime', runtime || undefined],
    ['OS', s('os.type')],
    ['Revision', s('vcs.revision')],
    ['Cloud', [s('cloud.provider'), s('cloud.region')].filter(Boolean).join(' · ') || undefined],
  ];
  return rows.filter((r): r is [string, string] => !!r[1]);
}
