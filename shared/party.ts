export const PARTY_MAX_MEMBERS = 4;
export const PARTY_INVITE_SECONDS = 30;
export const PARTY_COUNTDOWN_SECONDS = 3;

export type PartyAction = { t: 'party' } & (
  | { action: 'create' | 'leave' | 'disband' }
  | { action: 'invite' | 'kick'; id: number }
  | { action: 'inviteReply' | 'battleReply'; id: number; accept: boolean }
  | { action: 'challenge' | 'battleCancel'; id: number }
);

export interface PartyMember {
  id: number;
  username: string;
}

export interface PartyRoster {
  id: number;
  leader: number;
  members: PartyMember[];
}

export interface PartyListing {
  id: number;
  leader: string;
  size: number;
}

export type PartyState = {
  t: 'partyState';
  party: PartyRoster | null;
  invite: { id: number; leader: string } | null;
};

export type PartyBattlePhase =
  | 'incoming' | 'outgoing' | 'countdown' | 'active' | 'eliminated'
  | 'declined' | 'cancelled' | 'expired' | 'won' | 'lost';

export type PartyBattleStatus = {
  t: 'partyBattle';
  id: number;
  opponent: string;
  size: number;
  phase: PartyBattlePhase;
  eliminated: number[];
  seconds?: number;
};

export type PartyUpdate =
  | PartyState
  | { t: 'partyDirectory'; parties: PartyListing[] }
  | PartyBattleStatus;
