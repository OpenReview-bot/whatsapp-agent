import { UserRound, UsersRound } from 'lucide-react';
import type { ChatSummary } from '../api/types';

export function ChatAvatar({chat,variant}: {chat:ChatSummary; variant:'chat'|'thread'}) {
  const initial = chat.name.trim().match(/^\p{L}/u)?.[0];
  return <span className={'wa-avatar wa-avatar-'+variant} aria-hidden="true">
    {chat.avatarUrl?<img src={chat.avatarUrl} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false}/>:initial?initial.toLocaleUpperCase():chat.isGroup?<UsersRound size={20}/>:<UserRound size={20}/>}
  </span>;
}
