import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  EmailProviderKey,
  EmailConnectorDto,
  EmailSubscriberPayload,
  EmailRemoteList,
} from '@instance/types';
import {
  encryptApiKey,
  decryptApiKey,
  maskApiKey,
  EmailGatewayService,
  getEmailProviderCatalog,
} from '@instance/email-connectors';
import {
  SaveEmailConnectorDto,
  TestEmailConnectionDto,
  SendTestLeadDto,
  BulkExportContactsDto,
} from './dto/email-connectors.dto';

@Injectable()
export class EmailConnectorsService {
  private readonly logger = new Logger(EmailConnectorsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async listConnectors(companyId: string): Promise<EmailConnectorDto[]> {
    const connectors = await (this.prisma as any).companyEmailConnector.findMany({
      where: { companyId },
      orderBy: { createdAt: 'asc' },
    });

    return connectors.map((c: any) => {
      const decrypted = decryptApiKey(c.encryptedApiKey);
      return {
        id: c.id,
        companyId: c.companyId,
        providerKey: c.providerKey as EmailProviderKey,
        name: c.name || null,
        maskedApiKey: maskApiKey(decrypted),
        apiEndpoint: c.apiEndpoint || null,
        defaultListId: c.defaultListId || null,
        defaultTag: c.defaultTag || null,
        isActive: c.isActive,
        isDefault: c.isDefault,
        lastPingAt: c.lastPingAt ? c.lastPingAt.toISOString() : null,
        lastPingStatus: c.lastPingStatus || null,
        lastError: c.lastError || null,
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
      };
    });
  }

  async saveConnector(companyId: string, dto: SaveEmailConnectorDto): Promise<EmailConnectorDto> {
    const catalog = getEmailProviderCatalog(dto.providerKey);
    if (!catalog) {
      throw new BadRequestException(`Unknown email provider: ${dto.providerKey}`);
    }

    const existing = await (this.prisma as any).companyEmailConnector.findUnique({
      where: {
        companyId_providerKey: {
          companyId,
          providerKey: dto.providerKey,
        },
      },
    });

    let encryptedKey: string;
    if (dto.apiKey) {
      encryptedKey = encryptApiKey(dto.apiKey.trim());
    } else if (existing) {
      encryptedKey = existing.encryptedApiKey;
    } else {
      throw new BadRequestException('API key is required for new email connector');
    }

    // If marked as default, clear other defaults for this company
    if (dto.isDefault) {
      await (this.prisma as any).companyEmailConnector.updateMany({
        where: { companyId, isDefault: true },
        data: { isDefault: false },
      });
    }

    const saved = await (this.prisma as any).companyEmailConnector.upsert({
      where: {
        companyId_providerKey: {
          companyId,
          providerKey: dto.providerKey,
        },
      },
      create: {
        companyId,
        providerKey: dto.providerKey,
        name: dto.name || catalog.name,
        encryptedApiKey: encryptedKey,
        apiEndpoint: dto.apiEndpoint?.trim() || null,
        defaultListId: dto.defaultListId?.trim() || null,
        defaultTag: dto.defaultTag?.trim() || null,
        isActive: dto.isActive !== undefined ? dto.isActive : true,
        isDefault: dto.isDefault || false,
      },
      update: {
        name: dto.name || catalog.name,
        encryptedApiKey: encryptedKey,
        apiEndpoint: dto.apiEndpoint?.trim() || null,
        defaultListId: dto.defaultListId !== undefined ? dto.defaultListId : existing?.defaultListId,
        defaultTag: dto.defaultTag !== undefined ? dto.defaultTag : existing?.defaultTag,
        isActive: dto.isActive !== undefined ? dto.isActive : existing?.isActive,
        isDefault: dto.isDefault !== undefined ? dto.isDefault : existing?.isDefault,
      },
    });

    const decrypted = decryptApiKey(saved.encryptedApiKey);
    return {
      id: saved.id,
      companyId: saved.companyId,
      providerKey: saved.providerKey as EmailProviderKey,
      name: saved.name || null,
      maskedApiKey: maskApiKey(decrypted),
      apiEndpoint: saved.apiEndpoint || null,
      defaultListId: saved.defaultListId || null,
      defaultTag: saved.defaultTag || null,
      isActive: saved.isActive,
      isDefault: saved.isDefault,
      lastPingAt: saved.lastPingAt ? saved.lastPingAt.toISOString() : null,
      lastPingStatus: saved.lastPingStatus || null,
      lastError: saved.lastError || null,
      createdAt: saved.createdAt.toISOString(),
      updatedAt: saved.updatedAt.toISOString(),
    };
  }

  async deleteConnector(companyId: string, id: string): Promise<{ success: boolean }> {
    const connector = await (this.prisma as any).companyEmailConnector.findFirst({
      where: { id, companyId },
    });

    if (!connector) {
      throw new NotFoundException('Email connector not found');
    }

    await (this.prisma as any).companyEmailConnector.delete({
      where: { id },
    });

    return { success: true };
  }

  async testConnection(companyId: string, dto: TestEmailConnectionDto) {
    let apiKey = dto.apiKey?.trim();
    let apiEndpoint = dto.apiEndpoint;

    if (!apiKey) {
      const existing = await (this.prisma as any).companyEmailConnector.findUnique({
        where: {
          companyId_providerKey: {
            companyId,
            providerKey: dto.providerKey,
          },
        },
      });

      if (!existing) {
        throw new BadRequestException('No API key provided and no existing connector found');
      }
      apiKey = decryptApiKey(existing.encryptedApiKey);
      apiEndpoint = existing.apiEndpoint || undefined;
    }

    const result = await EmailGatewayService.testConnection(
      dto.providerKey,
      apiKey,
      apiEndpoint
    );

    // Update connector ping status if it exists
    await (this.prisma as any).companyEmailConnector.updateMany({
      where: { companyId, providerKey: dto.providerKey },
      data: {
        lastPingAt: new Date(),
        lastPingStatus: result.success ? 'SUCCESS' : 'FAILED',
        lastError: result.error || null,
      },
    });

    return result;
  }

  async getRemoteLists(companyId: string, connectorId: string): Promise<EmailRemoteList[]> {
    const connector = await (this.prisma as any).companyEmailConnector.findFirst({
      where: { id: connectorId, companyId },
    });

    if (!connector) {
      throw new NotFoundException('Connector not found');
    }

    return EmailGatewayService.fetchAudiences(
      connector.providerKey as EmailProviderKey,
      connector.encryptedApiKey,
      connector.apiEndpoint,
      true
    );
  }

  async sendTestLead(companyId: string, dto: SendTestLeadDto) {
    let connector: any;

    if (dto.connectorId) {
      connector = await (this.prisma as any).companyEmailConnector.findFirst({
        where: { id: dto.connectorId, companyId },
      });
    } else if (dto.providerKey) {
      connector = await (this.prisma as any).companyEmailConnector.findUnique({
        where: {
          companyId_providerKey: {
            companyId,
            providerKey: dto.providerKey,
          },
        },
      });
    }

    let encryptedKey: string;
    let providerKey: EmailProviderKey;
    let apiEndpoint: string | null | undefined;
    let targetListId = dto.targetListId || connector?.defaultListId;

    if (dto.apiKey && dto.providerKey) {
      encryptedKey = encryptApiKey(dto.apiKey.trim());
      providerKey = dto.providerKey;
      apiEndpoint = dto.apiEndpoint;
    } else if (connector) {
      encryptedKey = connector.encryptedApiKey;
      providerKey = connector.providerKey as EmailProviderKey;
      apiEndpoint = connector.apiEndpoint;
    } else {
      throw new BadRequestException('No valid credentials or connector found to send test lead');
    }

    const payload: EmailSubscriberPayload = {
      email: dto.testEmail.trim(),
      firstName: 'Test',
      lastName: 'Subscriber',
      username: 'ponytail_test',
      tags: ['ponytail_test_lead'],
    };

    const result = await EmailGatewayService.dispatchLead({
      providerKey,
      encryptedApiKey: encryptedKey,
      apiEndpoint,
      listId: targetListId || '',
      tagId: dto.targetTag || connector?.defaultTag || undefined,
      payload,
    });

    if (connector) {
      await (this.prisma as any).emailConnectorSyncLog.create({
        data: {
          connectorId: connector.id,
          email: dto.testEmail.trim(),
          providerContactId: result.providerContactId || null,
          status: result.success ? 'SUCCESS' : 'FAILED',
          errorMessage: result.error || null,
          source: 'test_lead_ping',
        },
      });
    }

    return result;
  }

  async getFailedSyncs(companyId: string) {
    const logs = await (this.prisma as any).emailConnectorSyncLog.findMany({
      where: {
        connector: { companyId },
        status: 'FAILED',
      },
      include: {
        connector: {
          select: { providerKey: true, name: true },
        },
      },
      orderBy: { syncedAt: 'desc' },
      take: 50,
    });

    return {
      totalFailed: logs.length,
      logs: logs.map((l: any) => ({
        id: l.id,
        email: l.email,
        providerKey: l.connector.providerKey,
        providerName: l.connector.name,
        errorMessage: l.errorMessage,
        source: l.source,
        syncedAt: l.syncedAt.toISOString(),
      })),
    };
  }

  async retryFailedSyncs(companyId: string) {
    const failedLogs = await (this.prisma as any).emailConnectorSyncLog.findMany({
      where: {
        connector: { companyId, isActive: true },
        status: 'FAILED',
      },
      include: {
        connector: true,
      },
      take: 50,
    });

    let succeeded = 0;
    let failed = 0;

    for (const log of failedLogs) {
      const result = await EmailGatewayService.dispatchLead({
        providerKey: log.connector.providerKey as EmailProviderKey,
        encryptedApiKey: log.connector.encryptedApiKey,
        apiEndpoint: log.connector.apiEndpoint,
        listId: log.connector.defaultListId || '',
        tagId: log.connector.defaultTag || undefined,
        payload: { email: log.email },
      });

      if (result.success) {
        succeeded++;
        await (this.prisma as any).emailConnectorSyncLog.update({
          where: { id: log.id },
          data: {
            status: 'SUCCESS',
            errorMessage: null,
            providerContactId: result.providerContactId || null,
          },
        });
      } else {
        failed++;
        await (this.prisma as any).emailConnectorSyncLog.update({
          where: { id: log.id },
          data: {
            errorMessage: result.error || 'Retry failed',
          },
        });
      }
    }

    return { total: failedLogs.length, succeeded, failed };
  }

  /**
   * Dispatches dual-write:
   * 1. Direct provider push (immediate)
   * 2. Upserts ContactCapture and links to AudienceListMember
   * 3. Records EmailConnectorSyncLog
   */
  async dispatchDualWrite(options: {
    companyId: string;
    instagramAccountId?: string;
    instagramUserId?: string;
    username?: string | null;
    email: string;
    phone?: string | null;
    targetAudienceListId?: string | null;
    emailConnectorId?: string | null;
    targetProviderListId?: string | null;
    source: 'automation_dm' | 'ai_agent' | 'sales_prompt' | 'bio_page';
    bioLeadId?: string | null;
  }) {
    const {
      companyId,
      instagramAccountId,
      instagramUserId,
      username,
      email,
      phone,
      targetAudienceListId,
      emailConnectorId,
      targetProviderListId,
      source,
      bioLeadId,
    } = options;

    // 1. Resolve email connector (specified or company default)
    let connector: any = null;
    if (emailConnectorId) {
      connector = await (this.prisma as any).companyEmailConnector.findFirst({
        where: { id: emailConnectorId, companyId, isActive: true },
      });
    } else {
      connector = await (this.prisma as any).companyEmailConnector.findFirst({
        where: { companyId, isActive: true, isDefault: true },
      });
      if (!connector) {
        // Fallback to any active connector
        connector = await (this.prisma as any).companyEmailConnector.findFirst({
          where: { companyId, isActive: true },
        });
      }
    }

    // 2. Direct Provider Push (Synchronous)
    let providerResult: { success: boolean; providerContactId?: string; error?: string } = {
      success: false,
    };

    if (connector) {
      const listId = targetProviderListId || connector.defaultListId || '';
      try {
        providerResult = await EmailGatewayService.dispatchLead({
          providerKey: connector.providerKey as EmailProviderKey,
          encryptedApiKey: connector.encryptedApiKey,
          apiEndpoint: connector.apiEndpoint,
          listId,
          tagId: connector.defaultTag || undefined,
          payload: {
            email,
            phone: phone || undefined,
            username: username || undefined,
          },
        });
      } catch (err: any) {
        providerResult = { success: false, error: err.message };
      }
    }

    // 3. Local Audience Save (Upsert ContactCapture)
    let contactCaptureRecord: any = null;
    let resolvedAccountId = instagramAccountId;
    let resolvedUserId = instagramUserId;

    if (!resolvedAccountId || !resolvedUserId) {
      // Find company's primary instagram account or create/use a synthetic ID for bio leads
      const account = await this.prisma.instagramAccount.findFirst({
        where: { companyId },
        select: { id: true },
      });
      if (account?.id) {
        resolvedAccountId = account.id;
        resolvedUserId = bioLeadId ? `bio_${bioLeadId}` : `web_${email.replace(/[^a-zA-Z0-9]/g, '_')}`;
      }
    }

    if (resolvedAccountId && resolvedUserId) {
      try {
        const existing = await this.prisma.contactCapture.findUnique({
          where: {
            instagramAccountId_instagramUserId: {
              instagramAccountId: resolvedAccountId,
              instagramUserId: resolvedUserId,
            },
          },
        });

        const existingEmails = Array.isArray(existing?.emails) ? (existing.emails as string[]) : [];
        const existingPhones = Array.isArray(existing?.phoneNumbers) ? (existing.phoneNumbers as string[]) : [];

        const updatedEmails = Array.from(new Set([...existingEmails, email]));
        const updatedPhones = phone ? Array.from(new Set([...existingPhones, phone])) : existingPhones;

        contactCaptureRecord = await this.prisma.contactCapture.upsert({
          where: {
            instagramAccountId_instagramUserId: {
              instagramAccountId: resolvedAccountId,
              instagramUserId: resolvedUserId,
            },
          },
          create: {
            instagramAccountId: resolvedAccountId,
            instagramUserId: resolvedUserId,
            username: username || (bioLeadId ? 'bio_subscriber' : null),
            emails: updatedEmails,
            phoneNumbers: updatedPhones,
            targetAudienceListId: targetAudienceListId || null,
          },
          update: {
            username: username || undefined,
            emails: updatedEmails,
            phoneNumbers: updatedPhones,
            ...(targetAudienceListId ? { targetAudienceListId } : {}),
          },
        });

        // Link to audience list member if list ID is specified
        if (targetAudienceListId && contactCaptureRecord?.id) {
          await this.prisma.audienceListMember.upsert({
            where: {
              audienceListId_contactCaptureId: {
                audienceListId: targetAudienceListId,
                contactCaptureId: contactCaptureRecord.id,
              },
            },
            create: {
              audienceListId: targetAudienceListId,
              contactCaptureId: contactCaptureRecord.id,
            },
            update: {},
          });
        }
      } catch (err: any) {
        this.logger.warn(`Failed to upsert ContactCapture: ${err.message}`);
      }
    }

    // 4. Record Sync Log
    if (connector) {
      try {
        await (this.prisma as any).emailConnectorSyncLog.create({
          data: {
            connectorId: connector.id,
            contactCaptureId: contactCaptureRecord?.id || null,
            bioLeadId: bioLeadId || null,
            email,
            providerContactId: providerResult.providerContactId || null,
            status: providerResult.success ? 'SUCCESS' : 'FAILED',
            errorMessage: providerResult.error || null,
            source,
          },
        });
      } catch (logErr: any) {
        this.logger.warn(`Failed to record EmailConnectorSyncLog: ${logErr.message}`);
      }
    }

    return {
      providerSuccess: providerResult.success,
      providerContactId: providerResult.providerContactId,
      contactCaptureId: contactCaptureRecord?.id,
    };
  }

  async bulkExportContacts(companyId: string, dto: BulkExportContactsDto) {
    const connector = await (this.prisma as any).companyEmailConnector.findFirst({
      where: { id: dto.connectorId, companyId },
    });

    if (!connector) {
      throw new NotFoundException('Email connector not found');
    }

    const listId = dto.targetListId || connector.defaultListId || '';
    const tagId = dto.targetTag || connector.defaultTag || undefined;
    const contacts = dto.contacts || [];

    let succeeded = 0;
    let failed = 0;
    const errors: string[] = [];

    const chunkSize = 5;
    for (let i = 0; i < contacts.length; i += chunkSize) {
      const chunk = contacts.slice(i, i + chunkSize);
      await Promise.all(
        chunk.map(async (c) => {
          if (!c.email) return;
          try {
            const res = await EmailGatewayService.dispatchLead({
              providerKey: connector.providerKey as EmailProviderKey,
              encryptedApiKey: connector.encryptedApiKey,
              apiEndpoint: connector.apiEndpoint,
              listId,
              tagId,
              payload: {
                email: c.email.trim(),
                phone: c.phone || undefined,
                username: c.username || undefined,
                firstName: c.firstName || undefined,
                lastName: c.lastName || undefined,
                tags: ['bulk_export'],
              },
            });

            if (res.success) {
              succeeded++;
            } else {
              failed++;
              if (res.error) errors.push(`${c.email}: ${res.error}`);
            }

            await (this.prisma as any).emailConnectorSyncLog.create({
              data: {
                connectorId: connector.id,
                email: c.email.trim(),
                providerContactId: res.providerContactId || null,
                status: res.success ? 'SUCCESS' : 'FAILED',
                errorMessage: res.error || null,
                source: 'bulk_export',
              },
            });
          } catch (err: any) {
            failed++;
            errors.push(`${c.email}: ${err.message}`);
          }
        })
      );
    }

    return {
      total: contacts.length,
      succeeded,
      failed,
      errors: errors.slice(0, 10),
    };
  }
}

