import { SlideLoadError } from './errors';
import type { DatasetEntry, SlideSource, SlideSourceAdapter } from './types';

export class SlideSourceRegistry {
  private readonly adapters: SlideSourceAdapter[] = [];

  register(adapter: SlideSourceAdapter): void {
    this.adapters.push(adapter);
    this.adapters.sort((a, b) => b.priority - a.priority);
  }

  listAdapters(): SlideSourceAdapter[] {
    return [...this.adapters];
  }

  async open(entry: DatasetEntry): Promise<SlideSource> {
    for (const adapter of this.adapters) {
      if (!(await adapter.canOpen(entry))) {
        continue;
      }
      try {
        return await adapter.open(entry);
      } catch (err) {
        if (err instanceof SlideLoadError && err.code === 'FALLBACK_TO_OPENSLIDE') {
          continue;
        }
        throw err;
      }
    }

    throw new SlideLoadError(
      'UNSUPPORTED_FORMAT',
      `No compatible slide adapter found for "${entry.label}" (${entry.kind}).`
    );
  }
}
