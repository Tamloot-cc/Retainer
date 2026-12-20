import { Signer } from '@aws-sdk/rds-signer';

/** Explicit passwordless hosted login. Ordinary Postgres URLs keep their usual authentication. */
export function isRdsIamUrl(value: string): boolean {
  return URL.canParse(value) && new URL(value).protocol === 'postgres+iam:';
}

export function rdsIamEndpoint(value: string) {
  const url = new URL(value);
  const port = Number(url.port || 5432);
  if (
    url.protocol !== 'postgres+iam:' ||
    !url.hostname ||
    !url.username ||
    url.password ||
    url.pathname.length < 2 ||
    url.search ||
    url.hash ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error('Invalid passwordless RDS IAM database URL.');
  }
  return {
    host: url.hostname,
    port,
    user: decodeURIComponent(url.username),
    database: decodeURIComponent(url.pathname.slice(1)),
  };
}

/** Convert the existing migration owner's URL during the one-time hosted cutover. */
export function iamUrlFromPasswordUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('Expected a Postgres owner database URL.');
  }
  const iamUrl = `postgres+iam://${url.username}@${url.host}${url.pathname}`;
  rdsIamEndpoint(iamUrl);
  return iamUrl;
}

/** Both database drivers call the password callback for every new physical connection. */
export function rdsIamConnection(value: string) {
  const endpoint = rdsIamEndpoint(value);
  const region = process.env.AWS_REGION;
  if (!region) throw new Error('AWS_REGION is required for RDS IAM authentication.');
  const signer = new Signer({
    hostname: endpoint.host,
    port: endpoint.port,
    username: endpoint.user,
    region,
  });
  // Lambda loads the RDS CA bundle through NODE_EXTRA_CA_CERTS. Always verify
  // the server's certificate and hostname before sending the signed token.
  return {
    ...endpoint,
    ssl: { rejectUnauthorized: true, servername: endpoint.host },
    password: () => signer.getAuthToken(),
  };
}
