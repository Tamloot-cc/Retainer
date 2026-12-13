import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { newChat } from './first-message.js';
export function useStartChat() {
  const navigate = useNavigate();
  return useMutation({
    mutationFn: (text?: string) => newChat(text),
    onSuccess: (chat) => void navigate({ to: '/chat/$id', params: { id: chat.id } }),
  });
}
