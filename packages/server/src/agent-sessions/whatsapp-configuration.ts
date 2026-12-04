import type { Config } from '../config.js';
import type { Sql } from '../db/client.js';
import { type AgentTaskDriver, agentTaskDriver } from './dispatch.js';
import {
  type WhatsAppConfig,
  type WhatsAppMessageRequest,
  WhatsAppProvider,
  type WhatsAppSenderConfig,
} from './whatsapp-provider.js';
import { WhatsAppWorker } from './whatsapp-worker.js';

export type WhatsAppChannelConfig = { provider: WhatsAppConfig; driver: AgentTaskDriver };

function senderConfig(
  config: Config,
  post?: WhatsAppMessageRequest,
): WhatsAppSenderConfig | undefined {
  const {
    RETAINER_AGENT_WHATSAPP_PHONE_NUMBER_ID: phoneNumberId,
    RETAINER_AGENT_WHATSAPP_BUSINESS_NUMBER: businessNumber,
    RETAINER_AGENT_WHATSAPP_ACCESS_TOKEN: accessToken,
    RETAINER_AGENT_WHATSAPP_TEMPLATE: template,
    RETAINER_AGENT_WHATSAPP_LANGUAGE: language,
  } = config;
  if (!phoneNumberId || !businessNumber || !template || (!post && !accessToken)) return undefined;
  const sender = { phoneNumberId, businessNumber, template, language };
  if (post) return { ...sender, post };
  if (accessToken) return { ...sender, accessToken };
}

export function whatsAppChannelConfig(
  config: Config,
  post?: WhatsAppMessageRequest,
): WhatsAppChannelConfig | undefined {
  const {
    RETAINER_AGENT_WHATSAPP_APP_SECRET: appSecret,
    RETAINER_AGENT_WHATSAPP_VERIFY_TOKEN: verifyToken,
    RETAINER_AGENT_WHATSAPP_DIGEST_KEY: digestKey,
    RETAINER_PUBLIC_ORIGIN: origin,
  } = config;
  const sender = senderConfig(config, post);
  const driver = agentTaskDriver(config);
  if (
    !config.RETAINER_AUTH_SECRET ||
    !config.RETAINER_MASTRA_DATABASE_URL ||
    !driver ||
    !sender ||
    !appSecret ||
    !verifyToken ||
    !digestKey ||
    !origin
  )
    return undefined;
  return {
    driver,
    provider: { ...sender, appSecret, verifyToken, digestKey, origin },
  };
}

export function whatsAppWorker(config: Config, sql: Sql, post?: WhatsAppMessageRequest) {
  const sender = post ? senderConfig(config, post) : whatsAppChannelConfig(config)?.provider;
  const driver = agentTaskDriver(config);
  const origin = config.RETAINER_PUBLIC_ORIGIN;
  if (!sender || !driver || !origin || !config.RETAINER_MASTRA_DATABASE_URL) return undefined;
  return new WhatsAppWorker(
    sql,
    new WhatsAppProvider(sql, sender),
    driver,
    config.RETAINER_MASTRA_DATABASE_URL,
    origin,
  );
}
