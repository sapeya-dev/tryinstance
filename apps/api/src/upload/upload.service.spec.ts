import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, InternalServerErrorException } from '@nestjs/common';
import { UploadService } from './upload.service';

describe('UploadService (Cloudflare R2)', () => {
  let prismaMock: any;

  beforeEach(() => {
    prismaMock = {
      user: {
        findUnique: vi.fn(),
      },
    };
    delete process.env.R2_ACCOUNT_ID;
    delete process.env.R2_ACCESS_KEY_ID;
    delete process.env.R2_SECRET_ACCESS_KEY;
  });

  it('rejects upload when file is missing', async () => {
    const service = new UploadService(prismaMock);
    await expect(service.uploadFile(null as any, 'media')).rejects.toThrow(BadRequestException);
  });

  it('rejects upload for unsupported folder', async () => {
    const service = new UploadService(prismaMock);
    const mockFile: any = { originalname: 'test.png', mimetype: 'image/png', size: 1024, buffer: Buffer.from('') };
    await expect(service.uploadFile(mockFile, 'forbidden-folder')).rejects.toThrow(BadRequestException);
  });

  it('rejects upload for unsupported file extension', async () => {
    const service = new UploadService(prismaMock);
    const mockFile: any = { originalname: 'malicious.exe', mimetype: 'application/x-msdownload', size: 1024, buffer: Buffer.from('') };
    await expect(service.uploadFile(mockFile, 'media')).rejects.toThrow(BadRequestException);
  });

  it('throws error when Cloudflare R2 credentials are not configured', async () => {
    const service = new UploadService(prismaMock);
    const mockFile: any = { originalname: 'avatar.png', mimetype: 'image/png', size: 1024, buffer: Buffer.from('') };
    await expect(service.uploadFile(mockFile, 'media')).rejects.toThrow(InternalServerErrorException);
  });

  it('successfully uploads to Cloudflare R2 when credentials are set', async () => {
    process.env.R2_ACCOUNT_ID = 'test-account-id';
    process.env.R2_ACCESS_KEY_ID = 'test-key-id';
    process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
    process.env.R2_BUCKET_NAME = 'instance-media';
    process.env.R2_PUBLIC_URL = 'https://pub-demo.r2.dev';

    const service = new UploadService(prismaMock);
    const sendMock = vi.fn().mockResolvedValue({});
    (service as any).s3Client = { send: sendMock };

    const mockFile: any = {
      originalname: 'logo.png',
      mimetype: 'image/png',
      size: 2048,
      buffer: Buffer.from('test-image-data'),
    };

    const result = await service.uploadFile(mockFile, 'company-assets', 'Acme Corp');

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(result.url).toContain('https://pub-demo.r2.dev/company-assets/acme-corp/');
    expect(result.url).toMatch(/\.png$/);
    expect(result.folder).toBe('company-assets');
  });

  it('rejects a .png file sent with image/svg+xml MIME type', async () => {
    const service = new UploadService(prismaMock);
    const mockFile: any = {
      originalname: 'evil.png',
      mimetype: 'image/svg+xml',
      size: 512,
      buffer: Buffer.from('<svg onload="alert(1)"/>'),
    };
    await expect(service.uploadFile(mockFile, 'media')).rejects.toThrow(BadRequestException);
  });

  it('passes canonical ContentType from EXTENSION_TO_MIME to PutObjectCommand', async () => {
    process.env.R2_ACCOUNT_ID = 'test-account-id';
    process.env.R2_ACCESS_KEY_ID = 'test-key-id';
    process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
    process.env.R2_BUCKET_NAME = 'instance-media';
    process.env.R2_PUBLIC_URL = 'https://pub-demo.r2.dev';

    const service = new UploadService(prismaMock);
    const sendMock = vi.fn().mockResolvedValue({});
    (service as any).s3Client = { send: sendMock };

    const mockFile: any = {
      originalname: 'clip.wav',
      mimetype: 'audio/x-wav',
      size: 1024,
      buffer: Buffer.from('riff'),
    };

    await service.uploadFile(mockFile, 'media', 'Acme');
    expect(sendMock).toHaveBeenCalledTimes(1);
    const cmd = sendMock.mock.calls[0][0];
    expect(cmd.input.ContentType).toBe('audio/wav');
  });

  it.each([
    ['photo.png', 'image/png', 'image/png'],
    ['photo.jpg', 'image/jpeg', 'image/jpeg'],
    ['track.mp3', 'audio/mpeg', 'audio/mpeg'],
    ['voice.m4a', 'audio/x-m4a', 'audio/mp4'],
    ['clip.webm', 'video/webm', 'video/webm'],
    ['doc.pdf', 'application/pdf', 'application/pdf'],
    ['data.csv', 'text/csv', 'text/csv'],
    ['data.csv', 'application/vnd.ms-excel', 'text/csv'],
    ['notes.txt', 'text/plain', 'text/plain'],
  ])('accepts valid %s upload with MIME %s', async (originalname, mimetype, expectedContentType) => {
    process.env.R2_ACCOUNT_ID = 'test-account-id';
    process.env.R2_ACCESS_KEY_ID = 'test-key-id';
    process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
    process.env.R2_BUCKET_NAME = 'instance-media';
    process.env.R2_PUBLIC_URL = 'https://pub-demo.r2.dev';

    const service = new UploadService(prismaMock);
    const sendMock = vi.fn().mockResolvedValue({});
    (service as any).s3Client = { send: sendMock };

    const mockFile: any = { originalname, mimetype, size: 128, buffer: Buffer.from('ok') };
    const result = await service.uploadFile(mockFile, 'media', 'Acme');
    expect(result.folder).toBe('media');
    expect(sendMock.mock.calls[0][0].input.ContentType).toBe(expectedContentType);
  });
});
