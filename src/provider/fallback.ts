import type { ProviderProfile } from '../config.js';
import type { CompletionRequest, ProviderEvent } from './types.js';
import { OpenAICompatClient } from './openai-chat.js';
import type { EventLog } from '../log/events.js';

/**
 * Same model pool can be reached through several gateways. Try them in order and
 * stick to the one that answers, so a single dead endpoint does not end a run.
 */
export class FallbackClient {
  private readonly clients: OpenAICompatClient[];
  private active = 0;

  constructor(
    readonly profiles: ProviderProfile[],
    private readonly log?: EventLog,
    onRetry?: (attempt: number, delayMs: number, reason: string) => void,
  ) {
    this.clients = profiles.map((p) => new OpenAICompatClient(p, { onRetry }));
  }

  get profile(): ProviderProfile {
    return this.profiles[this.active]!;
  }

  /** the smallest context window across the chain decides when to compact */
  get contextWindow(): number {
    return Math.min(...this.profiles.map((p) => p.contextWindow));
  }

  async *stream(req: CompletionRequest): AsyncGenerator<ProviderEvent> {
    let lastError: unknown;
    for (let offset = 0; offset < this.clients.length; offset++) {
      const index = (this.active + offset) % this.clients.length;
      const client = this.clients[index]!;
      let emitted = false;
      try {
        for await (const event of client.stream(req)) {
          emitted = true;
          yield event;
        }
        this.active = index;
        return;
      } catch (err) {
        lastError = err;
        const message = err instanceof Error ? err.message : String(err);
        this.log?.append('provider.error', { profile: client.profile.id, model: client.profile.model, message, emitted });
        if (emitted) throw err; // can't silently restart: the model already spoke
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
}
