/** Notifier interface and the Slack incoming-webhook adapter. */

export interface Notifier {
  /** Tell people that a run needs them. Throw on delivery failure. */
  notify(event: string, runId: string, ref: string, url: string, message: string): Promise<void>;
}

/** Slack refuses a section block whose text is longer than this (HTTP 400, `invalid_blocks`). */
export const SLACK_BLOCK_TEXT_LIMIT = 3000;

/**
 * `text` cut to `limit` code points with an ellipsis. A cut that lands inside an entity (`&am`) or a link (`<https://…|Run`)
 * drops the unfinished piece, so Slack never reads a half-written one as markup.
 */
export function cutSlackText(text: string, limit: number): string {
  const points = Array.from(text);
  if (points.length <= limit) return text;
  const cut = points.slice(0, limit - 1).join("");
  return `${cut.replace(/&[a-z]*$|<[^>]*$/, "")}…`;
}

export class SlackNotifier implements Notifier {
  constructor(readonly webhookUrl: string) {}

  /** `message` is Slack text already: the engine escapes what a person or a model wrote and builds the links. */
  async notify(event: string, runId: string, ref: string, url: string, message: string): Promise<void> {
    const text = cutSlackText(
      `*${event}* factory run \`${runId}\` for <${url}|${ref}>: ${message}`,
      SLACK_BLOCK_TEXT_LIMIT,
    );
    const payload = {
      text,
      blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
      metadata: { event_type: `factory_${event.toLowerCase()}`, event_payload: { run_id: runId, ref } },
    };
    let status: number;
    try {
      const r = await fetch(this.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      status = r.status;
      await r.body?.cancel();
    } catch (error) {
      // The webhook URL is a secret: report the error type only, never its message or cause.
      throw new Error(`Slack webhook request failed: ${error instanceof Error ? error.name : "Error"}`);
    }
    if (status >= 300) throw new Error(`Slack webhook returned HTTP ${status}`);
  }
}

export class NullNotifier implements Notifier {
  async notify(): Promise<void> {
    return;
  }
}

/** Fans out notifications to multiple Notifier implementations. */
export class CompositeNotifier implements Notifier {
  constructor(readonly notifiers: ReadonlyArray<Notifier>) {}

  async notify(event: string, runId: string, ref: string, url: string, message: string): Promise<void> {
    const errors: Array<unknown> = [];
    for (const n of this.notifiers) {
      try {
        await n.notify(event, runId, ref, url, message);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0 && errors.length === this.notifiers.length) {
      throw errors[0];
    }
  }
}
