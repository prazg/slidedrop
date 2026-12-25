import type { BridgeClient } from '../../bridge/bridgeClient';
import { SlideLoadError } from '../../core/errors';
import type {
  ChannelHistogram,
  DecodedTile,
  SlideMetadata,
  SlideSource,
  TileRequest,
} from '../../core/types';

export class LocalBridgeSlideSource implements SlideSource {
  readonly id: string;
  readonly datasetId: string;
  readonly engine = 'local-bridge' as const;
  readonly metadata: SlideMetadata;

  private readonly client: BridgeClient;
  private readonly abortController = new AbortController();
  private closed = false;

  private constructor(client: BridgeClient, datasetId: string, metadata: SlideMetadata) {
    this.client = client;
    this.datasetId = datasetId;
    this.id = `bridge:${datasetId}`;
    this.metadata = metadata;
  }

  static async open(
    client: BridgeClient,
    datasetId: string,
    signal?: AbortSignal
  ): Promise<LocalBridgeSlideSource> {
    const metadata = await client.getMetadata(datasetId, signal);
    return new LocalBridgeSlideSource(client, datasetId, metadata);
  }

  async getTile(req: TileRequest, signal?: AbortSignal): Promise<DecodedTile> {
    const { combined, cleanup } = this.createRequestSignal(signal);
    try {
      return await this.client.getTile(this.datasetId, req, combined);
    } finally {
      cleanup();
    }
  }

  async getThumbnail(maxDim?: number): Promise<DecodedTile | ImageBitmap | null> {
    const { combined, cleanup } = this.createRequestSignal();
    try {
      return await this.client.getThumbnail(this.datasetId, maxDim, combined);
    } finally {
      cleanup();
    }
  }

  async getAssociatedImage(name: string): Promise<ImageBitmap | null> {
    const { combined, cleanup } = this.createRequestSignal();
    try {
      return await this.client.getAssociatedImage(this.datasetId, name, combined);
    } finally {
      cleanup();
    }
  }

  async sampleChannelHistogram(channel: number, z?: number): Promise<ChannelHistogram> {
    const { combined, cleanup } = this.createRequestSignal();
    try {
      return await this.client.sampleChannelHistogram(this.datasetId, channel, z, combined);
    } finally {
      cleanup();
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.abortController.abort();
  }

  private createRequestSignal(externalSignal?: AbortSignal): {
    combined: AbortSignal;
    cleanup: () => void;
  } {
    if (this.closed || this.abortController.signal.aborted) {
      throw new SlideLoadError('ABORTED', 'Bridge slide source is closed.');
    }
    if (externalSignal?.aborted) {
      throw new SlideLoadError('ABORTED', 'Bridge request aborted.');
    }
    if (!externalSignal) {
      return { combined: this.abortController.signal, cleanup: () => {} };
    }

    const linked = new AbortController();
    const onSourceAbort = () => linked.abort();
    const onExternalAbort = () => linked.abort();

    this.abortController.signal.addEventListener('abort', onSourceAbort, { once: true });
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });

    return {
      combined: linked.signal,
      cleanup: () => {
        this.abortController.signal.removeEventListener('abort', onSourceAbort);
        externalSignal.removeEventListener('abort', onExternalAbort);
      },
    };
  }
}
