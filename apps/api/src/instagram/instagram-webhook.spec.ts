import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'crypto';
import { InstagramWebhooksController } from './instagram.controller';
import { InstagramService } from './instagram.service';
import { InstagramWebhookRouterService } from './services/instagram-webhook-router.service';

describe('Instagram Webhook Signature Verification', () => {
  let service: InstagramService;
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.INSTAGRAM_APP_SECRET = 'meta_test_app_secret_12345';
    // Instantiate InstagramService with empty/mocked dependencies since verifyWebhookSignature is pure
    service = new InstagramService(
      null as any,
      null as any,
    );
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('validates a genuine Meta HMAC-SHA256 signature', () => {
    const rawPayload = JSON.stringify({
      object: 'instagram',
      entry: [{ id: '123456789', time: 1700000000 }],
    });

    const hmac = crypto.createHmac('sha256', 'meta_test_app_secret_12345');
    hmac.update(rawPayload);
    const validHex = hmac.digest('hex');
    const signatureHeader = `sha256=${validHex}`;

    const isValid = service.verifyWebhookSignature(rawPayload, signatureHeader);
    expect(isValid).toBe(true);
  });

  it('rejects an altered or forged webhook payload', () => {
    const rawPayload = JSON.stringify({ object: 'instagram', entry: [] });
    const fakeSignature = `sha256=${'a'.repeat(64)}`;

    const isValid = service.verifyWebhookSignature(rawPayload, fakeSignature);
    expect(isValid).toBe(false);
  });

  it('rejects when signature header or app secret is missing', () => {
    delete process.env.INSTAGRAM_APP_SECRET;
    delete process.env.META_APP_SECRET;

    const isValid = service.verifyWebhookSignature('{}', 'sha256=123');
    expect(isValid).toBe(false);
  });

  it('processes echo messaging events from native mobile apps, pauses AI, and cancels followups', async () => {
    let convUpdated = false;
    let msgCreated = false;
    let followUpCancelled = false;

    const mockPrisma = {
      instagramAccount: {
        findFirst: async () => ({ id: 'acc_1', username: 'mybrand' }),
      },
      conversation: {
        findFirst: async () => ({ id: 'conv_1', isAiActive: true }),
        update: async () => {
          convUpdated = true;
          return {};
        },
        create: async () => ({ id: 'conv_1' }),
      },
      pendingFollowUp: {
        updateMany: async () => {
          followUpCancelled = true;
          return {};
        },
      },
      message: {
        create: async () => {
          msgCreated = true;
          return {};
        },
      },
    };

    const echoService = new InstagramService(mockPrisma as any, null as any);
    await (echoService as any).processEchoMessagingEvent({
      sender: { id: 'business_ig_id' },
      recipient: { id: 'prospect_ig_id' },
      message: { mid: 'mid_echo_123', text: 'Hello from iPhone app!', is_echo: true },
    });

    expect(convUpdated).toBe(true);
    expect(msgCreated).toBe(true);
    expect(followUpCancelled).toBe(true);
  });

  it('drops duplicate webhook messages on retry via Redis idempotency guard', async () => {
    let messageCreateCount = 0;
    const mockPrisma = {
      instagramAccount: {
        findFirst: async () => ({ id: 'acc_1', instagramUserId: 'recipient_1' }),
      },
      conversation: {
        findFirst: async () => ({ id: 'conv_1', participantUsername: 'prospect_user' }),
        findUnique: async () => ({ id: 'conv_1', isAiActive: false }),
        update: async () => ({ id: 'conv_1' }),
      },
      automationExecution: {
        findFirst: async () => null,
      },
      automation: {
        findMany: async () => [],
      },
      message: {
        create: async () => {
          messageCreateCount++;
          return {};
        },
      },
      instagramUserProfile: {
        upsert: async () => ({ fullName: 'Prospect User', profilePictureUrl: 'http://pic.jpg' }),
      },
      pendingFollowUp: {
        updateMany: async () => ({ count: 0 }),
      },
    };

    // Real RedisService in in-memory fallback mode
    const { RedisService } = await import('../redis/redis.service');
    const redisService = new RedisService();

    const dedupService = new InstagramService(mockPrisma as any, null as any, redisService);

    const webhookPayload = {
      object: 'instagram',
      entry: [
        {
          id: 'acc_1',
          time: 1700000000,
          messaging: [
            {
              sender: { id: 'sender_123', username: 'prospect_user' },
              recipient: { id: 'recipient_1' },
              message: { mid: 'mid_unique_meta_dm_101', text: 'Interested in product!' },
            },
          ],
        },
      ],
    };

    // First arrival: should process and record message
    await dedupService.processWebhookEvent(webhookPayload);
    expect(messageCreateCount).toBe(1);

    // Second arrival (Meta 3-second retry of identical event): should be dropped by deduplication guard!
    await dedupService.processWebhookEvent(webhookPayload);
    expect(messageCreateCount).toBe(1); // Still 1, NOT 2!
  });

  it('drops duplicate comment webhook events on retry via Redis idempotency guard', async () => {
    let profileUpsertCount = 0;
    const mockPrisma = {
      instagramAccount: {
        findFirst: async () => ({ id: 'acc_1', instagramUserId: 'business_account_1' }),
      },
      instagramUserProfile: {
        upsert: async () => {
          profileUpsertCount++;
          return { fullName: 'Commenter User', profilePictureUrl: 'http://pic.jpg' };
        },
      },
      automation: {
        findMany: async () => [],
      },
    };

    const { RedisService } = await import('../redis/redis.service');
    const redisService = new RedisService();
    const dedupService = new InstagramService(mockPrisma as any, null as any, redisService);

    const commentPayload = {
      object: 'instagram',
      entry: [
        {
          id: 'business_account_1',
          time: 1700000000,
          changes: [
            {
              field: 'comments',
              value: {
                id: 'comment_meta_id_9999',
                text: 'Send me info please!',
                from: { id: 'commenter_user_777', username: 'commenter_user' },
              },
            },
          ],
        },
      ],
    };

    // First arrival: processes comment
    await dedupService.processWebhookEvent(commentPayload);
    expect(profileUpsertCount).toBe(1);

    // Retry arrival: duplicate dropped, CRM upsert and automation trigger skipped!
    await dedupService.processWebhookEvent(commentPayload);
    expect(profileUpsertCount).toBe(1); // Still 1!
  });

  it('drops duplicate postback webhook retries where mid is omitted via deterministic key', async () => {
    let messageCreateCount = 0;
    const mockPrisma = {
      instagramAccount: {
        findFirst: async () => ({ id: 'acc_1', instagramUserId: 'recipient_postback_1' }),
      },
      conversation: {
        findFirst: async () => ({ id: 'conv_pb', participantUsername: 'clicker_user' }),
        findUnique: async () => ({ id: 'conv_pb', isAiActive: false }),
        update: async () => ({ id: 'conv_pb' }),
      },
      automationExecution: {
        findFirst: async () => null,
      },
      automation: {
        findMany: async () => [],
      },
      message: {
        create: async () => {
          messageCreateCount++;
          return {};
        },
      },
      instagramUserProfile: {
        upsert: async () => ({ fullName: 'Clicker User', profilePictureUrl: null }),
      },
      pendingFollowUp: {
        updateMany: async () => ({ count: 0 }),
      },
    };

    const { RedisService } = await import('../redis/redis.service');
    const redisService = new RedisService();
    const dedupService = new InstagramService(mockPrisma as any, null as any, redisService);

    // Postback event with NO message.mid
    const postbackPayload = {
      object: 'instagram',
      entry: [
        {
          id: 'acc_1',
          time: 1700005000,
          messaging: [
            {
              sender: { id: 'sender_pb_88', username: 'clicker_user' },
              recipient: { id: 'recipient_postback_1' },
              timestamp: 1700005000,
              postback: {
                title: 'Get Discount',
                payload: 'PROMO_DISCOUNT_20',
              },
            },
          ],
        },
      ],
    };

    // First arrival: processes postback action
    await dedupService.processWebhookEvent(postbackPayload);
    expect(messageCreateCount).toBe(1);

    // 3-second Meta retry of identical postback: must be deduplicated and dropped!
    await dedupService.processWebhookEvent(postbackPayload);
    expect(messageCreateCount).toBe(1); // Not 2!
  });

  it('classifies story reply interactions as STORY in CRM lead profile creation', async () => {
    let capturedInteractionType: string | undefined;

    const mockPrisma = {
      instagramAccount: {
        findFirst: async () => ({ id: 'acc_story', username: 'mybrand' }),
      },
      conversation: {
        findFirst: async () => null,
        findUnique: async () => ({ id: 'conv_story_1', isAiActive: false, aiAgentConfig: null }),
        create: async () => ({ id: 'conv_story_1', isAiActive: false, participantUsername: 'story_fan' }),
      },
      automationExecution: {
        findFirst: async () => null,
      },
      automation: {
        findMany: async () => [],
      },
      message: {
        findUnique: async () => null,
        create: async () => ({ id: 'msg_story_1' }),
      },
      instagramUserProfile: {
        upsert: async (args: any) => {
          capturedInteractionType = args.create?.firstInteractionType;
          return { id: 'profile_1', fullName: 'Story Fan', profilePictureUrl: null };
        },
      },
      pendingFollowUp: {
        updateMany: async () => ({ count: 0 }),
      },
      backgroundJob: {
        create: async () => ({ id: 'job_1' }),
      },
      storyMention: {
        create: async () => ({ id: 'sm_1' }),
      },
    };

    const webhookService = new InstagramService(mockPrisma as any, null as any);

    const storyReplyPayload = {
      object: 'instagram',
      entry: [
        {
          id: 'acc_story',
          time: 1700006000,
          messaging: [
            {
              sender: { id: 'sender_story_fan', username: 'story_fan' },
              recipient: { id: 'acc_story' },
              timestamp: 1700006000,
              message: {
                mid: 'mid_story_reply_999',
                text: 'Loved your story!',
                reply_to: {
                  story: {
                    id: 'story_media_abc',
                    url: 'https://instagram.com/stories/...',
                  },
                },
              },
            },
          ],
        },
      ],
    };

    await webhookService.processWebhookEvent(storyReplyPayload);
    expect(capturedInteractionType).toBe('STORY');
  });

  describe('Human Takeover / Collision Prevention Protocol', () => {
    it('sets automationPausedUntil for 30 minutes when human sends message from phone app (echo)', async () => {
      let savedPausedUntil: Date | null = null;
      let aiDeactivated = false;

      const mockPrisma = {
        instagramAccount: {
          findFirst: async () => ({ id: 'acc_1', username: 'mybrand' }),
        },
        conversation: {
          findFirst: async () => ({ id: 'conv_1', isAiActive: true }),
          update: async (args: any) => {
            if (args.data?.automationPausedUntil) {
              savedPausedUntil = args.data.automationPausedUntil;
            }
            if (args.data?.isAiActive === false) {
              aiDeactivated = true;
            }
            return {};
          },
        },
        pendingFollowUp: {
          updateMany: async () => ({ count: 1 }),
        },
        message: {
          create: async () => ({ id: 'msg_1' }),
        },
      };

      const webhookService = new InstagramService(mockPrisma as any, null as any);
      const before = Date.now();
      await (webhookService as any).processEchoMessagingEvent({
        sender: { id: 'business_id' },
        recipient: { id: 'prospect_id' },
        message: { mid: 'mid_echo_phone', text: 'Hey, human operator here!' },
      });

      expect(savedPausedUntil).not.toBeNull();
      // Should be approximately 30 minutes in the future (within 5 seconds tolerance)
      const diffMs = (savedPausedUntil as any).getTime() - before;
      expect(diffMs).toBeGreaterThanOrEqual(30 * 60 * 1000 - 5000);
      expect(diffMs).toBeLessThanOrEqual(30 * 60 * 1000 + 5000);
      expect(aiDeactivated).toBe(true);
    });

    it('suppresses automations and AI for inbound prospect messages when automationPausedUntil is active', async () => {
      let automationTriggered = false;
      let aiTriggered = false;

      const mockRunner = {
        resumeWaitingExecution: async () => false,
        triggerMatchingAutomations: async () => {
          automationTriggered = true;
        },
      };

      const mockAiAgent = {
        extractContactInfoFromText: async () => {},
        executeAutonomousAiAgentPipeline: async () => {
          aiTriggered = true;
        },
      };

      const mockPrisma = {
        instagramAccount: {
          findFirst: async () => ({ id: 'acc_1', instagramUserId: 'biz_account_1' }),
        },
        conversation: {
          findFirst: async () => ({ id: 'conv_takeover_1', participantId: 'lead_1', participantUsername: 'lead_user' }),
          findUnique: async () => ({
            id: 'conv_takeover_1',
            isAiActive: true,
            automationPausedUntil: new Date(Date.now() + 25 * 60 * 1000), // active for next 25 minutes
          }),
          update: async () => ({ id: 'conv_takeover_1' }),
        },
        message: {
          create: async () => ({ id: 'msg_inbound_1' }),
        },
        instagramUserProfile: {
          upsert: async () => ({ id: 'prof_1', fullName: 'Lead User' }),
        },
        pendingFollowUp: {
          updateMany: async () => ({ count: 0 }),
        },
      };

      const webhookService = new InstagramWebhookRouterService(
        mockPrisma as any,
        null as any,
        null as any,
        mockRunner as any,
        mockAiAgent as any,
      );

      await webhookService.processWebhookEvent({
        object: 'instagram',
        entry: [
          {
            id: 'biz_account_1',
            time: 1700007000,
            messaging: [
              {
                sender: { id: 'lead_1' },
                recipient: { id: 'biz_account_1' },
                message: { mid: 'msg_lead_asking_price', text: 'what is your price?' },
              },
            ],
          },
        ],
      });

      // Human is in charge, neither automations nor AI should fire!
      expect(automationTriggered).toBe(false);
      expect(aiTriggered).toBe(false);
    });

    it('allows automations to trigger normally once automationPausedUntil has expired', async () => {
      let automationTriggered = false;

      const mockRunner = {
        resumeWaitingExecution: async () => false,
        triggerMatchingAutomations: async () => {
          automationTriggered = true;
        },
      };

      const mockPrisma = {
        instagramAccount: {
          findFirst: async () => ({ id: 'acc_1', instagramUserId: 'biz_account_1' }),
        },
        conversation: {
          findFirst: async () => ({ id: 'conv_expired_1', participantId: 'lead_2', participantUsername: 'lead_user_2' }),
          findUnique: async () => ({
            id: 'conv_expired_1',
            isAiActive: false,
            automationPausedUntil: new Date(Date.now() - 5 * 60 * 1000), // expired 5 minutes ago
          }),
          update: async () => ({ id: 'conv_expired_1' }),
        },
        message: {
          create: async () => ({ id: 'msg_inbound_2' }),
        },
        instagramUserProfile: {
          upsert: async () => ({ id: 'prof_2', fullName: 'Lead User 2' }),
        },
        pendingFollowUp: {
          updateMany: async () => ({ count: 0 }),
        },
      };

      const webhookService = new InstagramWebhookRouterService(
        mockPrisma as any,
        null as any,
        null as any,
        mockRunner as any,
      );

      await webhookService.processWebhookEvent({
        object: 'instagram',
        entry: [
          {
            id: 'biz_account_1',
            time: 1700008000,
            messaging: [
              {
                sender: { id: 'lead_2' },
                recipient: { id: 'biz_account_1' },
                message: { mid: 'msg_lead_asking_link', text: 'send me the link' },
              },
            ],
          },
        ],
      });

      // Timer expired, automations naturally resume!
      expect(automationTriggered).toBe(true);
    });

    it('ensures human pause on Lead A does not pause automations for Lead B', async () => {
      let leadBAutomationTriggered = false;

      const mockRunner = {
        resumeWaitingExecution: async () => false,
        triggerMatchingAutomations: async (acc: any, senderId: string) => {
          if (senderId === 'lead_B') {
            leadBAutomationTriggered = true;
          }
        },
      };

      const mockPrisma = {
        instagramAccount: {
          findFirst: async () => ({ id: 'acc_1', instagramUserId: 'biz_account_1' }),
        },
        conversation: {
          findFirst: async (args: any) => {
            if (args.where?.participantId === 'lead_B') {
              return { id: 'conv_lead_B', participantId: 'lead_B' };
            }
            return { id: 'conv_lead_A', participantId: 'lead_A' };
          },
          findUnique: async (args: any) => {
            if (args.where?.id === 'conv_lead_B') {
              return {
                id: 'conv_lead_B',
                isAiActive: false,
                automationPausedUntil: null, // Lead B is NOT paused!
              };
            }
            return {
              id: 'conv_lead_A',
              isAiActive: false,
              automationPausedUntil: new Date(Date.now() + 30 * 60 * 1000), // Lead A is paused
            };
          },
          update: async () => ({ id: 'conv_lead_B' }),
        },
        message: {
          create: async () => ({ id: 'msg_inbound_lead_B' }),
        },
        instagramUserProfile: {
          upsert: async () => ({ id: 'prof_B', fullName: 'Lead B' }),
        },
        pendingFollowUp: {
          updateMany: async () => ({ count: 0 }),
        },
      };

      const webhookService = new InstagramWebhookRouterService(
        mockPrisma as any,
        null as any,
        null as any,
        mockRunner as any,
      );

      // Lead B sends a message
      await webhookService.processWebhookEvent({
        object: 'instagram',
        entry: [
          {
            id: 'biz_account_1',
            time: 1700009000,
            messaging: [
              {
                sender: { id: 'lead_B' },
                recipient: { id: 'biz_account_1' },
                message: { mid: 'msg_lead_B_trigger', text: 'START' },
              },
            ],
          },
        ],
      });

      // Lead B's automations must fire without being hindered by Lead A's pause
      expect(leadBAutomationTriggered).toBe(true);
    });
  });

  it('routes live_comments webhook to LIVE_COMMENT trigger and marks CRM firstInteractionType as LIVE_COMMENT', async () => {
    let capturedInteractionType: string | null = null;
    let createdJobPayload: any = null;

    const mockPrisma = {
      instagramAccount: {
        findFirst: async () => ({
          id: 'acc_live_1',
          instagramUserId: 'biz_account_live',
          accessToken: 'IGAA_mock_token',
        }),
      },
      instagramUserProfile: {
        upsert: async (args: any) => {
          capturedInteractionType = args.create?.firstInteractionType;
          return {
            fullName: 'Live Stream Viewer',
            profilePictureUrl: 'http://pic.jpg',
            username: 'live_viewer_1',
          };
        },
        findUnique: async () => ({
          username: 'live_viewer_1',
          fullName: 'Live Stream Viewer',
          status: 'New',
        }),
      },
      automation: {
        findMany: async (args: any) => {
          if (args.where?.triggerType === 'LIVE_COMMENT') {
            return [
              {
                id: 'auto_live_123',
                name: 'Live Stream Flash Sale',
                isActive: true,
                triggerType: 'LIVE_COMMENT',
                triggerKeywords: ['deal', 'offer'],
                triggerMatchType: 'FUZZY',
                nodes: [
                  {
                    id: 'node_trigger',
                    nodeId: 'node_trigger',
                    type: 'TRIGGER_LIVE_COMMENT',
                    config: {
                      keywords: ['deal', 'offer'],
                      fuzzyMatch: true,
                    },
                    nextNodeIds: ['node_dm'],
                  },
                  {
                    id: 'node_dm',
                    nodeId: 'node_dm',
                    type: 'ACTION_SEND_DM',
                    config: {
                      message: 'Here is your live stream discount link: https://offer.com',
                      delayEnabled: true,
                      delaySeconds: 30, // Must be forced to 0 for live
                    },
                    nextNodeIds: [],
                  },
                ],
              },
            ];
          }
          return [];
        },
      },
      automationExecution: {
        findFirst: async () => null,
        create: async () => ({ id: 'exec_live_1' }),
      },
      conversation: {
        upsert: async () => ({ id: 'conv_live_1' }),
      },
      backgroundJob: {
        create: async (args: any) => {
          createdJobPayload = args.data?.payload;
          return { id: 'job_live_1' };
        },
      },
    };

    const dedupService = new InstagramService(mockPrisma as any, null as any, null as any);

    const liveCommentPayload = {
      object: 'instagram',
      entry: [
        {
          id: 'biz_account_live',
          time: 1700008888,
          changes: [
            {
              field: 'live_comments',
              value: {
                id: 'live_comment_999',
                text: 'deal please!',
                from: { id: 'viewer_user_888', username: 'live_viewer_1' },
                media: { id: 'live_media_broadcast_123' },
              },
            },
          ],
        },
      ],
    };

    await dedupService.processWebhookEvent(liveCommentPayload);

    // Verify CRM recorded interaction type as LIVE_COMMENT
    expect(capturedInteractionType).toBe('LIVE_COMMENT');

    // Verify Send DM background job was created with isPrivateReply and instant dispatch (delaySeconds: 0)
    expect(createdJobPayload).toBeDefined();
    expect(createdJobPayload.isPrivateReply).toBe(true);
    expect(createdJobPayload.commentId).toBe('live_comment_999');
    expect(createdJobPayload.delaySeconds).toBe(0);
    expect(createdJobPayload.recipientId).toBe('viewer_user_888');
    expect(createdJobPayload.message).toContain('https://offer.com');
  });
});

describe('Instagram Webhook Verification Handshake', () => {
  const originalEnv = process.env;
  const controller = new InstagramWebhooksController(null as any);

  const mockResponse = () => {
    const res: any = {};
    res.type = vi.fn(() => res);
    res.status = vi.fn(() => res);
    res.send = vi.fn(() => res);
    res.json = vi.fn(() => res);
    return res;
  };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('echoes hub.challenge as text/plain for a valid verify token', () => {
    process.env.META_WEBHOOK_VERIFY_TOKEN = 'secret_verify_tok';
    const res = mockResponse();

    controller.verifyWebhook('subscribe', 'secret_verify_tok', '<script>chal</script>', res);

    expect(res.type).toHaveBeenCalledWith('text/plain');
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.send).toHaveBeenCalledWith('<script>chal</script>');
  });

  it('fails closed when META_WEBHOOK_VERIFY_TOKEN is unset', () => {
    delete process.env.META_WEBHOOK_VERIFY_TOKEN;
    const res = mockResponse();

    controller.verifyWebhook('subscribe', 'instance_verify_token', 'chal_123', res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.send).not.toHaveBeenCalled();
  });

  it('rejects a wrong verify token of the same length', () => {
    process.env.META_WEBHOOK_VERIFY_TOKEN = 'secret_verify_tok';
    const res = mockResponse();

    controller.verifyWebhook('subscribe', 'secret_verify_tox', 'chal_123', res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.send).not.toHaveBeenCalled();
  });
});
