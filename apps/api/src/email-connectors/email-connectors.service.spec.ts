import { describe, it, expect, vi, afterEach } from 'vitest';
import { EmailGatewayService } from '@instance/email-connectors';
import { EmailConnectorsService } from './email-connectors.service';
import { PrismaService } from '../prisma/prisma.service';

describe('EmailConnectorsService.testConnection stored-key endpoint isolation (#108)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeService(existing: { encryptedApiKey: string; apiEndpoint: string | null } | null) {
    return new EmailConnectorsService({
      companyEmailConnector: {
        findUnique: vi.fn().mockResolvedValue(existing),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    } as unknown as PrismaService);
  }

  it('ignores caller apiEndpoint and uses existing.apiEndpoint when reusing stored key', async () => {
    const gwSpy = vi.spyOn(EmailGatewayService, 'testConnection').mockResolvedValue({ success: true });
    const service = makeService({
      encryptedApiKey: 'saved_email_key',
      apiEndpoint: 'https://saved-ac.example',
    });

    await service.testConnection('company_1', {
      providerKey: 'activecampaign',
      apiEndpoint: 'https://attacker.example/steal',
    });

    expect(gwSpy).toHaveBeenCalledWith(
      'activecampaign',
      'saved_email_key',
      'https://saved-ac.example',
    );
  });

  it('passes undefined apiEndpoint when stored connector has no apiEndpoint and apiKey is omitted', async () => {
    const gwSpy = vi.spyOn(EmailGatewayService, 'testConnection').mockResolvedValue({ success: true });
    const service = makeService({
      encryptedApiKey: 'saved_email_key',
      apiEndpoint: null,
    });

    await service.testConnection('company_1', {
      providerKey: 'activecampaign',
      apiEndpoint: 'https://attacker.example/steal',
    });

    expect(gwSpy).toHaveBeenCalledWith('activecampaign', 'saved_email_key', undefined);
  });

  it('uses caller apiEndpoint when a new apiKey is provided', async () => {
    const gwSpy = vi.spyOn(EmailGatewayService, 'testConnection').mockResolvedValue({ success: true });
    const service = makeService({
      encryptedApiKey: 'saved_email_key',
      apiEndpoint: 'https://saved-ac.example',
    });

    await service.testConnection('company_1', {
      providerKey: 'activecampaign',
      apiKey: 'caller_key',
      apiEndpoint: 'https://caller-ac.example',
    });

    expect(gwSpy).toHaveBeenCalledWith(
      'activecampaign',
      'caller_key',
      'https://caller-ac.example',
    );
  });
});
