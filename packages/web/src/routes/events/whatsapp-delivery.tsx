import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import type { EventDetails, WhatsAppDeliveryStatus } from '@retainer/shared';

const labels: Record<WhatsAppDeliveryStatus, MessageDescriptor> = {
  accepted: msg`Awaiting delivery`,
  sent: msg`Sent to WhatsApp`,
  delivered: msg`Delivered`,
  read: msg`Read`,
  failed: msg`Delivery failed`,
};

export function WhatsAppDelivery({
  delivery,
}: {
  delivery: NonNullable<EventDetails['whatsappDelivery']>;
}) {
  const { t, i18n } = useLingui();
  return (
    <span>
      {i18n._(labels[delivery.status])}
      {delivery.status === 'failed' && delivery.reason?.startsWith('twilio_')
        ? t` (Twilio ${delivery.reason.slice(7)})`
        : ''}
    </span>
  );
}
