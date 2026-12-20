import { afterEach, describe, expect, it, vi } from 'vitest';
import { iamUrlFromPasswordUrl, isRdsIamUrl, rdsIamConnection, rdsIamEndpoint } from './rds-iam.js';

afterEach(() => vi.unstubAllEnvs());

describe('hosted RDS IAM connections', () => {
  const url = 'postgres+iam://retainer_app@db.example.test:5432/retainer';

  it('recognizes the explicit passwordless URL without changing normal URLs', () => {
    expect(isRdsIamUrl(url)).toBe(true);
    expect(
      iamUrlFromPasswordUrl(
        'postgres://retainer_app:pw@db.example.test:5432/retainer?sslmode=require',
      ),
    ).toBe(url);
    expect(isRdsIamUrl('postgres://retainer_app:password@db.example.test/retainer')).toBe(false);
    expect(rdsIamEndpoint(url)).toEqual({
      host: 'db.example.test',
      port: 5432,
      user: 'retainer_app',
      database: 'retainer',
    });
    for (const invalid of [
      'postgres+iam://retainer_app:pw@db.example.test/retainer',
      'postgres+iam://retainer_app@db.example.test/retainer?sslmode=disable',
      'postgres+iam://db.example.test/retainer',
    ])
      expect(() => rdsIamEndpoint(invalid)).toThrow('Invalid passwordless RDS IAM database URL');
  });

  it('signs a new connection using the AWS environment and verifies the database TLS hostname', async () => {
    vi.stubEnv('AWS_REGION', 'eu-central-1');
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIAEXAMPLE000000000');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test-credentials-not-real');
    vi.stubEnv('AWS_SESSION_TOKEN', 'test-session-not-real');
    const config = rdsIamConnection(url);
    expect(config.ssl).toEqual({ rejectUnauthorized: true, servername: 'db.example.test' });
    const token = new URL(`https://${await config.password()}`);
    expect(token.host).toBe('db.example.test:5432');
    expect(token.searchParams.get('DBUser')).toBe('retainer_app');
    expect(token.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(token.searchParams.get('X-Amz-Security-Token')).toBe('test-session-not-real');
    expect(token.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);
  });
});
