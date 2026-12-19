/** Worth retrying: rate limit, 5xx, network failure. */
export class TransientPlatformError extends Error {
  constructor(message: string, readonly retryAfterMs?: number) {
    super(message);
  }
}

/** Will never succeed: user blocked the account, comment deleted, window closed. */
export class PermanentPlatformError extends Error {}

export interface SendResult {
  platformMessageId: string;
}

/**
 * The outbound edge. The task says replying to comments and sending DMs already
 * exist, so this is the seam where those services plug in, one implementation
 * per platform. `idempotencyKey` is passed through for platforms that honour one.
 */
export interface PlatformClient {
  replyToComment(input: {
    accountId: string;
    commentId: string;
    text: string;
    idempotencyKey: string;
  }): Promise<SendResult>;
  sendDm(input: {
    accountId: string;
    toUserId: string;
    text: string;
    inReplyToCommentId?: string;
    idempotencyKey: string;
  }): Promise<SendResult>;
}

export interface SentMessage {
  kind: 'comment_reply' | 'dm';
  accountId: string;
  target: string;
  text: string;
  idempotencyKey: string;
}

/** In-memory stand-in for the real platform, used by the tests. */
export class FakePlatformClient implements PlatformClient {
  readonly sent: SentMessage[] = [];
  private failures: Error[] = [];
  private counter = 0;

  /** The next calls throw these errors, one each, before sends succeed again. */
  failNext(...errors: Error[]): void {
    this.failures.push(...errors);
  }

  async replyToComment(input: { accountId: string; commentId: string; text: string; idempotencyKey: string }) {
    return this.record({ kind: 'comment_reply', accountId: input.accountId, target: input.commentId, text: input.text, idempotencyKey: input.idempotencyKey });
  }

  async sendDm(input: { accountId: string; toUserId: string; text: string; idempotencyKey: string }) {
    return this.record({ kind: 'dm', accountId: input.accountId, target: input.toUserId, text: input.text, idempotencyKey: input.idempotencyKey });
  }

  private record(message: SentMessage): SendResult {
    const failure = this.failures.shift();
    if (failure) throw failure;
    this.sent.push(message);
    return { platformMessageId: `fake-${++this.counter}` };
  }
}
