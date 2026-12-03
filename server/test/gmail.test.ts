import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gmail } from 'googleapis/build/src/apis/gmail/index.js';
import { GmailService } from '../src/gmail.js';
import type { AI, GmailConfig, Store } from '../src/domain.js';
import type { Config } from '../src/config.js';
import type { Tracker } from '../src/service.js';

vi.mock('googleapis/build/src/apis/gmail/index.js', () => ({ gmail: vi.fn() }));

function setup(
  config: GmailConfig = { refreshToken: 'fake', historyId: '100' },
  ownerEmail = 'owner@gmail.com',
) {
  let saved = { ...config };
  const history = vi.fn().mockResolvedValue({ data: { historyId: '200', history: [] } });
  const list = vi.fn().mockResolvedValue({ data: { messages: [] } });
  const get = vi.fn();
  vi.mocked(gmail).mockReturnValue({
    users: { history: { list: history }, messages: { list, get } },
  } as never);
  const saveGmail = vi.fn(async (next: GmailConfig) => {
    saved = next;
  });
  const store = {
    getGmail: async () => saved,
    saveGmail,
    getIgnoredSenders: async () => [],
    isProcessed: vi.fn(async () => true),
    markProcessed: vi.fn(),
  } as unknown as Store;
  const classify = vi.fn().mockResolvedValue({ isJobRelated: false });
  const receive = vi.fn();
  const classifyReferralReply = vi.fn().mockResolvedValue('ready');
  const receiveReferralReply = vi.fn().mockResolvedValue('updated');
  const service = new GmailService(
    {
      OWNER_EMAIL: ownerEmail,
      OAUTH_CLIENT_ID: 'client',
      OAUTH_CLIENT_SECRET: 'secret',
      PUBLIC_URL: 'https://example.test',
    } as Config,
    store,
    { classify, classifyReferralReply } as unknown as AI,
    { receive, receiveReferralReply } as unknown as Tracker,
  );
  return {
    service,
    history,
    list,
    get,
    store,
    classify,
    receive,
    classifyReferralReply,
    receiveReferralReply,
    saveGmail,
    saved: () => saved,
  };
}
const notification = { emailAddress: 'owner@gmail.com', historyId: '200' };
beforeEach(() => vi.clearAllMocks());
describe('Gmail referral replies', () => {
  it.each([
    ['Referrer <referrer@example.com>', 'ready'],
    ['Another employee <other@example.com>', 'review'],
  ])(
    'correlates replies by thread and checks the sender before advancing %s',
    async (from, decision) => {
      const ctx = setup();
      vi.mocked(ctx.store.isProcessed).mockResolvedValue(false);
      ctx.store.findReferralApplications = vi.fn().mockResolvedValue([
        {
          id: 'job',
          referralSends: [{ threadId: 'thread', state: 'sent', email: 'referrer@example.com' }],
        },
      ]);
      ctx.history.mockResolvedValue({
        data: {
          historyId: '200',
          history: [{ messagesAdded: [{ message: { id: 'reply' } }] }],
        },
      });
      ctx.get.mockResolvedValue({
        data: {
          threadId: 'thread',
          labelIds: ['INBOX'],
          payload: {
            mimeType: 'text/plain',
            body: {
              data: Buffer.from('Go ahead and apply.\r\n> Quoted original message').toString(
                'base64url',
              ),
            },
            headers: [{ name: 'From', value: from }],
          },
        },
      });
      await ctx.service.processNotification(notification);
      expect(ctx.receiveReferralReply).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'reply' }),
        'job',
        decision,
      );
      expect(ctx.classify).not.toHaveBeenCalled();
      if (decision === 'ready')
        expect(ctx.classifyReferralReply).toHaveBeenCalledWith('Go ahead and apply.');
      else expect(ctx.classifyReferralReply).not.toHaveBeenCalled();
    },
  );
});
describe('Gmail sync cursor', () => {
  it('records lastSyncAt even for an empty successful notification', async () => {
    const ctx = setup();
    await ctx.service.processNotification(notification);
    expect(ctx.saved().historyId).toBe('200');
    expect(Date.parse(ctx.saved().lastSyncAt!)).not.toBeNaN();
    expect(ctx.list).not.toHaveBeenCalled();
  });
  it('resets expired cursor without backfill if there is no lastSyncAt', async () => {
    const ctx = setup();
    ctx.history.mockRejectedValue({ code: 404 });
    await ctx.service.processNotification(notification);
    expect(ctx.saved().historyId).toBe('200');
    expect(ctx.saved().lastSyncAt).toBeDefined();
    expect(ctx.list).not.toHaveBeenCalled();
    expect(ctx.get).not.toHaveBeenCalled();
  });
  it('only queries after lastSyncAt, paginates, and resets to notification cursor', async () => {
    const lastSyncAt = '2026-06-01T12:00:00.000Z';
    const ctx = setup({ refreshToken: 'fake', historyId: '100', lastSyncAt });
    ctx.history.mockRejectedValue({ code: 404 });
    ctx.list
      .mockResolvedValueOnce({
        data: { messages: [{ id: 'already-done' }], nextPageToken: 'next' },
      })
      .mockResolvedValueOnce({ data: { messages: [] } });
    await ctx.service.processNotification(notification);
    expect(ctx.list).toHaveBeenNthCalledWith(1, {
      userId: 'me',
      q: 'after:' + Date.parse(lastSyncAt) / 1000,
      pageToken: undefined,
    });
    expect(ctx.list).toHaveBeenNthCalledWith(2, {
      userId: 'me',
      q: 'after:' + Date.parse(lastSyncAt) / 1000,
      pageToken: 'next',
    });
    expect(ctx.saved().historyId).toBe('200');
    expect(ctx.get).not.toHaveBeenCalled();
  });
  it('does not advance the sync timestamp after a transient failure', async () => {
    const ctx = setup();
    ctx.history.mockRejectedValue({ code: 503 });
    await expect(ctx.service.processNotification(notification)).rejects.toEqual({ code: 503 });
    expect(ctx.saveGmail).not.toHaveBeenCalled();
  });
  it('initializes a missing cursor without processing historical email', async () => {
    const ctx = setup({ refreshToken: 'fake' });
    await ctx.service.processNotification(notification);
    expect(ctx.saved().historyId).toBe('200');
    expect(ctx.saved().lastSyncAt).toBeDefined();
    expect(ctx.history).not.toHaveBeenCalled();
  });
  it('ignores a different mailbox', async () => {
    const ctx = setup();
    await ctx.service.processNotification({ ...notification, emailAddress: 'someone@gmail.com' });
    expect(ctx.saveGmail).not.toHaveBeenCalled();
    expect(ctx.history).not.toHaveBeenCalled();
  });
  it.each([
    ['OWNER@GMAIL.COM', 'owner@gmail.com'],
    ['owner@gmail.com', 'OWNER@GMAIL.COM'],
    ['Owner@Gmail.com', 'oWNER@gMAIL.COM'],
  ])('processes mailbox %s for owner %s regardless of case', async (emailAddress, ownerEmail) => {
    const ctx = setup(undefined, ownerEmail);
    await ctx.service.processNotification({ ...notification, emailAddress });
    expect(ctx.history).toHaveBeenCalledOnce();
    expect(ctx.saveGmail).toHaveBeenCalledOnce();
    expect(ctx.saved().historyId).toBe('200');
  });
});

describe('email classification text limit', () => {
  function pendingEmail(text: string) {
    const ctx = setup();
    vi.mocked(ctx.store.isProcessed).mockResolvedValue(false);
    ctx.history.mockResolvedValue({
      data: { historyId: '200', history: [{ messagesAdded: [{ message: { id: 'new-mail' } }] }] },
    });
    ctx.get.mockResolvedValue({
      data: {
        payload: {
          mimeType: 'text/plain',
          headers: [
            { name: 'Subject', value: 'Application update' },
            { name: 'From', value: 'jobs@example.com' },
          ],
          body: { data: Buffer.from(text).toString('base64url') },
        },
      },
    });
    return ctx;
  }
  it.each([0, 100, 5999, 6000, 6001, 40000])(
    'caps a %s-character email body while retaining headers',
    async (length) => {
      const ctx = pendingEmail('x'.repeat(length));
      await ctx.service.processNotification(notification);
      expect(JSON.parse(ctx.classify.mock.calls[0][0])).toEqual({
        subject: 'Application update',
        from: 'jobs@example.com',
        text: 'x'.repeat(Math.min(length, 6000)),
      });
      expect(ctx.store.markProcessed).toHaveBeenCalledWith('new-mail');
    },
  );
  it('does not mark email processed or advance the cursor when classification fails', async () => {
    const ctx = pendingEmail('x'.repeat(10000));
    ctx.classify.mockRejectedValue(new Error('Gemini unavailable'));
    await expect(ctx.service.processNotification(notification)).rejects.toThrow(
      'Gemini unavailable',
    );
    expect(ctx.store.markProcessed).not.toHaveBeenCalled();
    expect(ctx.saveGmail).not.toHaveBeenCalled();
  });
  it('passes bounded body evidence beyond the snippet to application matching', async () => {
    const text = 'Hello. '.repeat(50) + 'JPMorganChase Talent Team ' + 'x'.repeat(7000);
    const ctx = pendingEmail(text);
    ctx.classify.mockResolvedValue({ isJobRelated: true });
    ctx.store.exclusive = async (work) => work();
    ctx.store.listApplications = async () => [];
    ctx.store.listReview = async () => [];
    await ctx.service.processNotification(notification);
    expect(ctx.receive).toHaveBeenCalledWith(
      expect.objectContaining({ snippet: text.slice(0, 300) }),
      { isJobRelated: true },
      text.slice(0, 6000),
    );
  });
});
