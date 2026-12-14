import type { EventDetails, WhatsAppDeliveryStatus } from '@retainer/shared';

const labels: Record<WhatsAppDeliveryStatus, string> = {
  accepted: 'Awaiting delivery',
  sent: 'Sent to WhatsApp',
  delivered: 'Delivered',
  read: 'Read',
  failed: 'Delivery failed',
};

export function WhatsAppDelivery({
  delivery,
}: {
  delivery: NonNullable<EventDetails['whatsappDelivery']>;
}) {
  return (
    <span>
      {labels[delivery.status]}
      {delivery.status === 'failed' && delivery.reason?.startsWith('twilio_')
        ? ` (Twilio ${delivery.reason.slice(7)})`
        : ''}
    </span>
  );
}
