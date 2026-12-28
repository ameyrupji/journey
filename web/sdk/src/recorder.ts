import { record } from 'rrweb';

export interface RecorderConfig {
  maskAllInputs: boolean;
  maskTextSelector: string;
  blockSelector?: string;
}

/** Privacy-first rrweb options: all text and inputs masked unless the caller explicitly loosens it. */
export function buildRecordOptions(cfg: RecorderConfig, emit: (event: unknown) => void) {
  return {
    emit,
    maskAllInputs: cfg.maskAllInputs,
    maskTextSelector: cfg.maskTextSelector,
    ...(cfg.blockSelector ? { blockSelector: cfg.blockSelector } : {}),
    recordCanvas: false,
    collectFonts: false,
    inlineStylesheet: true,
    sampling: { mousemove: 50, scroll: 150, input: 'last' as const },
    slimDOMOptions: {
      script: true,
      comment: true,
      headFavicon: true,
      headWhitespace: true,
      headMetaSocial: true,
      headMetaRobots: true,
      headMetaHttpEquiv: true,
      headMetaVerification: true,
    },
  };
}

/** The function that records a page (rrweb's `record`). */
export type RecordFn = typeof record;

/**
 * Starts and stops rrweb. The page may choose which build of rrweb records it (`loadRecorder`, for trying a new version on some people first,
 * see Version rollout): the loader returns that build's `record`, or nothing, and a loader that fails or returns nothing leaves the recording to the
 * rrweb bundled with the SDK, so a bad module never stops a session from being recorded.
 */
export class Recorder {
  private stopFn: (() => void) | undefined;
  private starting = false;
  private cancelled = false;

  constructor(
    private readonly cfg: RecorderConfig,
    private readonly emit: (event: unknown) => void,
    private readonly loader?: () => Promise<RecordFn | undefined>,
  ) {}

  get active(): boolean {
    return this.stopFn !== undefined || this.starting;
  }

  start(): void {
    if (this.stopFn || this.starting) return;
    this.cancelled = false;
    if (!this.loader) return this.run(record);
    this.starting = true;
    void this.loader()
      .catch(() => undefined)
      .then((fn) => {
        this.starting = false;
        if (!this.cancelled) this.run(fn ?? record);
      });
  }

  private run(fn: RecordFn): void {
    const stop = fn(buildRecordOptions(this.cfg, this.emit) as never);
    this.stopFn = stop ?? undefined;
  }

  stop(): void {
    this.cancelled = true;
    this.stopFn?.();
    this.stopFn = undefined;
  }
}
