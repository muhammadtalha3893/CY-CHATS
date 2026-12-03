// Compact, bundled, zero-tracker categorised & searchable emoji catalog for CY-CHATS.

export interface EmojiItem {
  e: string;
  n: string;
  c: EmojiCategoryId;
}

export type EmojiCategoryId =
  | 'all'
  | 'smileys'
  | 'gestures'
  | 'people'
  | 'hearts'
  | 'objects'
  | 'nature';

export const EMOJI_CATEGORIES: { id: EmojiCategoryId; label: string; icon: string }[] = [
  { id: 'all', label: 'All', icon: '✨' },
  { id: 'smileys', label: 'Smileys', icon: '😊' },
  { id: 'gestures', label: 'Gestures', icon: '👍' },
  { id: 'people', label: 'People', icon: '👨‍👩‍👧‍👦' },
  { id: 'hearts', label: 'Hearts', icon: '❤️' },
  { id: 'objects', label: 'Security', icon: '🔒' },
  { id: 'nature', label: 'Nature & Flags', icon: '🏳️‍🌈' },
];

export const QUICK_REACTION_SIX = ['👍', '❤️', '🔒', '🎉', '👀', '🙏'] as const;

export const EMOJI_CATALOG: EmojiItem[] = [
  // Smileys
  { e: '😀', n: 'grinning smile happy', c: 'smileys' },
  { e: '😊', n: 'blush warm smile happy', c: 'smileys' },
  { e: '😂', n: 'joy laugh tears funny', c: 'smileys' },
  { e: '🥹', n: 'holding back tears touched', c: 'smileys' },
  { e: '😎', n: 'sunglasses cool chill', c: 'smileys' },
  { e: '🤔', n: 'thinking hmm ponder', c: 'smileys' },
  { e: '🤫', n: 'shush quiet secret private', c: 'smileys' },
  { e: '🥳', n: 'party celebrate hooray', c: 'smileys' },
  { e: '😴', n: 'sleeping tired zzz', c: 'smileys' },
  { e: '🤯', n: 'mind blown shocked', c: 'smileys' },
  { e: '🫡', n: 'salute respect copy that', c: 'smileys' },
  { e: '🫠', n: 'melting awkward warm', c: 'smileys' },

  // Gestures
  { e: '👍', n: 'thumbs up approve ok yes', c: 'gestures' },
  { e: '👎', n: 'thumbs down no', c: 'gestures' },
  { e: '🙏', n: 'pray thanks please folded hands', c: 'gestures' },
  { e: '👏', n: 'clap applause bravo', c: 'gestures' },
  { e: '🙌', n: 'raised hands celebrate yay', c: 'gestures' },
  { e: '🤝', n: 'handshake deal agreed trust', c: 'gestures' },
  { e: '👋', n: 'wave hello hi bye', c: 'gestures' },
  { e: '✌️', n: 'peace victory two', c: 'gestures' },
  { e: '🤞', n: 'crossed fingers luck hope', c: 'gestures' },
  { e: '👀', n: 'eyes look watching seen', c: 'gestures' },
  { e: '💪', n: 'muscle strong flex', c: 'gestures' },
  { e: '✍️', n: 'writing note compose', c: 'gestures' },

  // People & ZWJ sequences
  { e: '👨‍👩‍👧‍👦', n: 'family parents children zwj group', c: 'people' },
  { e: '👩‍💻', n: 'technologist coder developer laptop', c: 'people' },
  { e: '🧑‍🔬', n: 'scientist researcher crypto', c: 'people' },
  { e: '🕵️', n: 'detective spy privacy', c: 'people' },
  { e: '🧑‍🚀', n: 'astronaut space explorer', c: 'people' },
  { e: '🫂', n: 'people hugging hug comfort', c: 'people' },

  // Hearts & Symbols
  { e: '❤️', n: 'red heart love like', c: 'hearts' },
  { e: '❤️‍🔥', n: 'heart on fire passion zwj', c: 'hearts' },
  { e: '💚', n: 'green heart forest cy-chats', c: 'hearts' },
  { e: '✨', n: 'sparkles magic clean new', c: 'hearts' },
  { e: '🔥', n: 'fire lit hot', c: 'hearts' },
  { e: '💯', n: 'hundred 100 perfect score', c: 'hearts' },
  { e: '🎉', n: 'tada party popper congrats', c: 'hearts' },
  { e: '✅', n: 'check verified success done', c: 'hearts' },
  { e: '⚡', n: 'zap lightning fast', c: 'hearts' },
  { e: '💬', n: 'speech bubble chat message', c: 'hearts' },

  // Security & Objects
  { e: '🔒', n: 'locked padlock encrypted e2ee secure', c: 'objects' },
  { e: '🔓', n: 'unlocked open padlock', c: 'objects' },
  { e: '🔐', n: 'locked with key private keypair', c: 'objects' },
  { e: '🔑', n: 'key passphrase secret', c: 'objects' },
  { e: '🛡️', n: 'shield protection verified safety', c: 'objects' },
  { e: '📱', n: 'phone mobile authenticator totp', c: 'objects' },
  { e: '📷', n: 'camera photo image picture', c: 'objects' },
  { e: '🎥', n: 'video camera movie call', c: 'objects' },
  { e: '📞', n: 'telephone receiver voice call', c: 'objects' },
  { e: '⏱️', n: 'stopwatch clock timer 30s', c: 'objects' },

  // Nature & Flags (including ZWJ rainbow flag)
  { e: '🏳️‍🌈', n: 'rainbow flag pride zwj banner', c: 'nature' },
  { e: '🌿', n: 'herb leaf sage botanical green', c: 'nature' },
  { e: '🌲', n: 'evergreen tree pine forest', c: 'nature' },
  { e: '🌙', n: 'crescent moon night dark', c: 'nature' },
  { e: '☀️', n: 'sun bright light day', c: 'nature' },
  { e: '🌍', n: 'globe earth world', c: 'nature' },
  { e: '🌊', n: 'ocean wave water', c: 'nature' },
  { e: '⭐', n: 'star favorite gold', c: 'nature' },
];

export function filterEmojis(query: string, category: EmojiCategoryId): EmojiItem[] {
  const q = query.trim().toLowerCase();
  return EMOJI_CATALOG.filter((item) => {
    if (category !== 'all' && item.c !== category) return false;
    if (!q) return true;
    return item.n.includes(q) || item.e.includes(q);
  });
}
