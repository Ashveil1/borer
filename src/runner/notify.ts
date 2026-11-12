export interface NotifyConfig {
  webhookUrl?: string;
  telegramToken?: string;
  telegramChatId?: string;
  discordWebhookUrl?: string;
  /** send at most this many notifications per run (default 20) */
  limit?: number;
}

export function notifyConfigFromEnv(env = process.env): NotifyConfig {
  return {
    webhookUrl: env.BORER_WEBHOOK_URL || undefined,
    telegramToken: env.BORER_TELEGRAM_TOKEN || undefined,
    telegramChatId: env.BORER_TELEGRAM_CHAT_ID || undefined,
    discordWebhookUrl: env.BORER_DISCORD_WEBHOOK || undefined,
    limit: Number(env.BORER_NOTIFY_LIMIT ?? 20),
  };
}

let sent = 0;

/** fire-and-forget: a broken notifier must never break a hunt */
export async function notify(cfg: NotifyConfig, subject: string, body: string): Promise<void> {
  const limit = cfg.limit ?? 20;
  if (sent >= limit) return;
  const text = `**${subject}**\n\n${body}`;
  const tasks: Promise<unknown>[] = [];

  if (cfg.webhookUrl) {
    tasks.push(
      fetch(cfg.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subject, text, body }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined),
    );
  }
  if (cfg.telegramToken && cfg.telegramChatId) {
    tasks.push(
      fetch(`https://api.telegram.org/bot${cfg.telegramToken}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: cfg.telegramChatId, text: text.slice(0, 4000) }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined),
    );
  }
  if (cfg.discordWebhookUrl) {
    tasks.push(
      fetch(cfg.discordWebhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: text.slice(0, 1900) }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined),
    );
  }

  if (tasks.length === 0) return;
  sent++;
  await Promise.allSettled(tasks);
}

export function resetNotifyCounter(): void {
  sent = 0;
}
