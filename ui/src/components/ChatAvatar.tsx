import { useState } from 'react';
import { UserRound, UsersRound } from 'lucide-react';
import type { ChatSummary } from '../api/types';

export function ChatAvatar({chat,variant}: {chat:ChatSummary; variant:'chat'|'thread'}) {
  // #263: a photo that fails to load (expired WhatsApp URL) falls back to the initial or the person icon.
  // Remembering the failed URL (not a flag) resets the fallback when the chat gets a new photo.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const initial = chat.name.trim().match(/^\p{L}/u)?.[0];
  const photo = chat.avatarUrl && chat.avatarUrl !== failedUrl ? chat.avatarUrl : undefined;
  return <span className={'wa-avatar wa-avatar-'+variant} aria-hidden="true">
    {photo?<img src={photo} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false} onError={() => setFailedUrl(photo)}/>:initial?initial.toLocaleUpperCase():chat.isGroup?<UsersRound size={20}/>:<UserRound size={20}/>}
  </span>;
}
