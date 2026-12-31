import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg, plural, t } from '@lingui/core/macro';
import type { AgentChannel } from '@retainer/shared';
import { type LucideIcon, Mail, MessageCircle, Phone } from 'lucide-react';
import { isolate } from '../../locales/format.js';
import { englishI18n } from '../../locales/i18n.js';
import { minutesText, secondsText } from './durations.js';

export const channelIcons: Record<AgentChannel, LucideIcon> = {
  email: Mail,
  whatsapp: MessageCircle,
  phone: Phone,
};

export const channelNames: Record<AgentChannel, MessageDescriptor> = {
  email: msg`Email`,
  whatsapp: msg`WhatsApp`,
  phone: msg`Phone`,
};
