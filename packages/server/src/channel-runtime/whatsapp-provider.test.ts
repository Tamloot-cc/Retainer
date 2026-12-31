import { expect, it } from 'vitest';
import { parseApprovedTemplate, renderWhatsAppTemplate } from './whatsapp-provider.js';

const card = {
  language: 'he',
  types: {
    'whatsapp/card': {
      body: 'הפגישה ב-{{1}}',
      header_text: 'מרפאה',
      footer: 'נתראה בקרוב',
      actions: [
        { type: 'URL', title: 'פרטים', url: 'https://clinic.example/visits/{{2}}' },
        { type: 'PHONE_NUMBER', title: 'Call', phone: '+12025550137' },
        { type: 'QUICK_REPLY', title: 'אישור', id: 'confirm' },
      ],
    },
    'twilio/text': { body: 'Fallback text.' },
    'twilio/media': { body: 'Unrelated fallback', media: ['https://clinic.example/logo.png'] },
  },
};
const approval = (status = 'approved', category = 'UTILITY') => ({
  whatsapp: { name: 'clinic_booking', category, status, content_type: 'whatsapp/card' },
});

it('uses the WhatsApp-approved content variant, showing destinations and rendering the body', () => {
  const template = parseApprovedTemplate(card, approval());
  expect(template).toMatchObject({
    name: 'clinic_booking',
    language: 'he',
    variables: ['1', '2'],
    buttons: [
      { type: 'url', url: 'https://clinic.example/visits/{{2}}' },
      { type: 'phone', phone: '+12025550137' },
      { type: 'reply', text: 'אישור' },
    ],
  });
  expect(renderWhatsAppTemplate(template, { '1': '18:20', '2': 'visit-42' })).toBe(
    'מרפאה\nהפגישה ב-18:20\nנתראה בקרוב',
  );
  expect(renderWhatsAppTemplate(template, { '1': '18:20', '2': '//example.net' })).toBeNull();
  expect(renderWhatsAppTemplate(template, { '1': '18:20' })).toBeNull();
  expect(renderWhatsAppTemplate(template, { '1': '18:20', '2': 'visit', '3': 'extra' })).toBeNull();
});

it.each([
  ['approved', 'MARKETING'],
  ['paused', 'UTILITY'],
  ['direct_send', 'UTILITY'],
])('refuses %s %s even if the content is supported', (status, category) => {
  expect(() => parseApprovedTemplate(card, approval(status, category))).toThrow();
});

it.each([
  'https://clinic.example{{2}}',
  'https://clinic.example/{{2}}/details',
  'https://{{2}}.example/info',
])('refuses a link whose variable does not fill a suffix on a fixed destination (%s)', (url) => {
  const content = structuredClone(card);
  content.types['whatsapp/card'].actions[0] = { type: 'URL', title: 'Details', url };
  expect(() => parseApprovedTemplate(content, approval())).toThrow();
});

it('reads the implicit quick reply type serialized by the Content API', () => {
  const type = 'twilio/quick-reply';
  const normalized = parseApprovedTemplate(
    {
      language: 'he',
      types: { [type]: { body: 'הפגישה ב-{{1}}', actions: [{ title: 'מגיעים', id: 'confirm' }] } },
    },
    { whatsapp: { ...approval().whatsapp, content_type: type } },
  );
  expect(normalized.buttons).toEqual([{ type: 'reply', text: 'מגיעים' }]);
});
