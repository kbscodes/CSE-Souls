import {
  PARTY_COUNTDOWN_SECONDS,
  PARTY_INVITE_SECONDS,
  PARTY_MAX_MEMBERS,
  type PartyAction,
  type PartyBattlePhase,
  type PartyListing,
  type PartyUpdate,
} from '../../../shared/party.js';
import type { RefusalReason } from '../../../shared/protocol.js';
import { TICK_RATE } from '../../../shared/sim.js';
import type { WorldPlayer } from './combat.js';

export function parsePartyAction(message: Record<string, unknown>): PartyAction | null {
  const { action, id, accept } = message;
  if (action === 'create' || action === 'leave' || action === 'disband') return { t: 'party', action };
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return null;
  if (action === 'invite' || action === 'kick' || action === 'challenge' || action === 'battleCancel') {
    return { t: 'party', action, id };
  }
  if ((action === 'inviteReply' || action === 'battleReply') && typeof accept === 'boolean') {
    return { t: 'party', action, id, accept };
  }
  return null;
}

interface Party {
  id: number;
  leader: WorldPlayer;
  members: WorldPlayer[];
}

interface Invitation {
  id: number;
  party: Party;
  until: number;
}

interface BattleTeam {
  party: Party;
  leaderName: string;
  members: readonly WorldPlayer[];
}

export interface PartyBattle {
  id: number;
  teams: readonly [BattleTeam, BattleTeam];
  phase: 'pending' | 'countdown' | 'active';
  until: number;
  seconds: number;
  defeated: Set<WorldPlayer>;
}

interface PartyHooks {
  findPlayer(id: number): WorldPlayer | undefined;
  send(player: WorldPlayer, update: PartyUpdate): void;
  refuse(player: WorldPlayer, reason: RefusalReason): void;
  canFight(player: WorldPlayer): boolean;
  canJoin(player: WorldPlayer, members: readonly WorldPlayer[]): boolean;
}

export class PartySystem {
  private readonly parties = new Map<number, Party>();
  private readonly membership = new Map<WorldPlayer, Party>();
  private readonly invites = new Map<WorldPlayer, Invitation>();
  private readonly battles = new Map<Party, PartyBattle>();
  // Keep the account reserved until the whole battle ends, even if its seat disconnects.
  private readonly enrolled = new Map<string, PartyBattle>();
  private nextId = 1;
  private now = 0;

  constructor(private readonly hooks: PartyHooks) {}

  sameParty(a: WorldPlayer, b: WorldPlayer): boolean {
    const party = this.membership.get(a);
    return party !== undefined && party === this.membership.get(b);
  }

  busy(player: WorldPlayer): boolean {
    return this.enrolled.has(player.userId);
  }

  committed(player: WorldPlayer): boolean {
    const battle = this.enrolled.get(player.userId);
    return battle !== undefined && battle.phase !== 'pending' && !battle.defeated.has(player) &&
      this.teamOf(battle, player) !== undefined;
  }

  combatFor(player: WorldPlayer): PartyBattle | undefined {
    const battle = this.enrolled.get(player.userId);
    if (battle?.phase === 'active' && !battle.defeated.has(player) && this.teamOf(battle, player)) return battle;
  }

  opponents(player: WorldPlayer, battle: PartyBattle): readonly WorldPlayer[] {
    if (this.combatFor(player) !== battle) return [];
    const [first, second] = battle.teams;
    return (first.members.includes(player) ? second : first).members;
  }

  private teamOf(battle: PartyBattle, player: WorldPlayer): BattleTeam | undefined {
    return battle.teams.find((team) => team.members.includes(player));
  }

  handle(player: WorldPlayer, action: PartyAction): void {
    if (player.gone) return;
    const party = this.membership.get(player);
    if (action.action === 'create') {
      if (party || this.busy(player)) return this.hooks.refuse(player, 'party_unavailable');
      const created = { id: this.nextId++, leader: player, members: [player] };
      this.parties.set(created.id, created);
      this.membership.set(player, created);
      this.invites.delete(player);
      this.publishRoster(created);
      return;
    }
    if (action.action === 'inviteReply') {
      this.replyToInvite(player, action.id, action.accept);
      return;
    }
    if (action.action === 'leave') {
      this.removeMember(player);
      return;
    }
    if (party?.leader !== player) return this.hooks.refuse(player, 'party_leader_only');
    switch (action.action) {
      case 'invite':
        this.invite(party, action.id);
        break;
      case 'kick': {
        const member = party.members.find((candidate) => candidate.id === action.id && candidate !== player);
        if (!member) return this.hooks.refuse(player, 'party_unavailable');
        if (this.battles.get(party)?.phase === 'active') return this.hooks.refuse(player, 'party_battle_in_progress');
        this.removeMember(member);
        break;
      }
      case 'disband':
        this.disband(party);
        break;
      case 'challenge':
        this.challenge(party, action.id);
        break;
      case 'battleReply':
        this.replyToBattle(party, action.id, action.accept);
        break;
      case 'battleCancel': {
        const battle = this.battles.get(party);
        if (battle?.id === action.id) this.cancel(battle, party);
        break;
      }
    }
  }

  private invite(party: Party, targetId: number): void {
    const leader = party.leader;
    if (party.members.length >= PARTY_MAX_MEMBERS) return this.hooks.refuse(leader, 'party_full');
    const target = this.hooks.findPlayer(targetId);
    if (!target || target.gone || this.membership.has(target) || this.invites.has(target) || this.busy(target) ||
      this.battles.has(party)) return this.hooks.refuse(leader, 'party_unavailable');
    this.invites.set(target, { id: this.nextId++, party, until: this.now + PARTY_INVITE_SECONDS * TICK_RATE });
    this.sendState(target);
  }

  private replyToInvite(player: WorldPlayer, id: number, accept: boolean): void {
    const invite = this.invites.get(player);
    if (!invite || invite.id !== id) return;
    if (!accept) {
      this.clearInvite(player);
      return;
    }
    const { party } = invite;
    if (this.membership.has(player) || this.busy(player) || this.battles.has(party) ||
      !this.hooks.canJoin(player, party.members)) return this.hooks.refuse(player, 'party_unavailable');
    if (party.members.length >= PARTY_MAX_MEMBERS) return this.hooks.refuse(player, 'party_full');
    this.invites.delete(player);
    party.members.push(player);
    this.membership.set(player, party);
    if (party.members.length === PARTY_MAX_MEMBERS) this.clearPartyInvites(party);
    this.publishRoster(party);
  }

  disconnect(player: WorldPlayer): void {
    this.invites.delete(player);
    this.removeMember(player);
  }

  private removeMember(player: WorldPlayer): void {
    const party = this.membership.get(player);
    if (!party) return;
    this.defeat(player);
    this.membership.delete(player);
    party.members.splice(party.members.indexOf(player), 1);
    if (party.leader === player) {
      this.clearPartyInvites(party);
      if (party.members.length) party.leader = party.members[0];
    }
    if (!party.members.length) this.parties.delete(party.id);
    this.sendState(player);
    this.publishRoster(party);
  }

  private disband(party: Party): void {
    const battle = this.battles.get(party);
    if (battle) this.cancel(battle, party);
    this.parties.delete(party.id);
    this.clearPartyInvites(party);
    for (const member of party.members) {
      this.membership.delete(member);
      this.sendState(member);
    }
    this.publishDirectory();
  }

  private sendState(player: WorldPlayer): void {
    if (player.gone) return;
    const party = this.membership.get(player);
    const invite = this.invites.get(player);
    this.hooks.send(player, {
      t: 'partyState',
      party: party ? {
        id: party.id,
        leader: party.leader.id,
        members: party.members.map(({ id, info }) => ({ id, username: info.username })),
      } : null,
      invite: invite ? { id: invite.id, leader: invite.party.leader.info.username } : null,
    });
  }

  private publishRoster(party: Party): void {
    for (const member of party.members) this.sendState(member);
    this.publishDirectory();
  }

  private publishDirectory(): void {
    const parties: PartyListing[] = [];
    for (const party of this.parties.values()) {
      if (party.members.length >= 2) parties.push({ id: party.id, leader: party.leader.info.username, size: party.members.length });
    }
    for (const party of this.parties.values()) this.hooks.send(party.leader, { t: 'partyDirectory', parties });
  }

  private clearInvite(player: WorldPlayer): void {
    this.invites.delete(player);
    this.sendState(player);
  }

  private clearPartyInvites(party: Party): void {
    for (const [player, invite] of this.invites) {
      if (invite.party === party) this.clearInvite(player);
    }
  }

  private challenge(party: Party, targetId: number): void {
    const rival = this.parties.get(targetId);
    if (!rival || rival === party || party.members.length < 2 || party.members.length !== rival.members.length ||
      [party, rival].some((team) => this.battles.has(team) ||
        team.members.some((member) => this.busy(member) || !this.hooks.canFight(member)))) {
      return this.hooks.refuse(party.leader, 'party_battle_unavailable');
    }
    const team = (group: Party): BattleTeam => ({
      party: group, leaderName: group.leader.info.username, members: [...group.members],
    });
    // Freeze both rosters here. Respawns and new logins can never add a fighter to this battle.
    const battle: PartyBattle = {
      id: this.nextId++, teams: [team(party), team(rival)], phase: 'pending',
      until: this.now + PARTY_INVITE_SECONDS * TICK_RATE, seconds: 0, defeated: new Set(),
    };
    for (const group of battle.teams) {
      this.battles.set(group.party, battle);
      for (const member of group.members) this.enrolled.set(member.userId, battle);
    }
    this.report(battle, battle.teams[0], 'outgoing');
    this.report(battle, battle.teams[1], 'incoming');
  }

  private replyToBattle(party: Party, id: number, accept: boolean): void {
    const battle = this.battles.get(party);
    if (battle?.id !== id || battle.phase !== 'pending' || battle.teams[1].party !== party) return;
    if (!accept) return this.finish(battle, 'declined');
    if (!this.ready(battle)) return this.hooks.refuse(party.leader, 'party_battle_unavailable');
    battle.phase = 'countdown';
    battle.until = this.now + PARTY_COUNTDOWN_SECONDS * TICK_RATE;
    this.countdown(battle, PARTY_COUNTDOWN_SECONDS);
  }

  private ready(battle: PartyBattle): boolean {
    return battle.teams.every((team) =>
      team.members.every((member) => battle.defeated.has(member) || this.hooks.canFight(member)));
  }

  tick(now: number): void {
    this.now = now;
    for (const [player, invite] of this.invites) {
      if (now >= invite.until) this.clearInvite(player);
    }
    for (const [party, battle] of this.battles) {
      if (battle.teams[0].party !== party) continue;
      if (battle.phase === 'pending') {
        if (now >= battle.until) this.finish(battle, 'expired');
        continue;
      }
      if (!this.ready(battle)) {
        this.finish(battle, 'cancelled');
        continue;
      }
      if (battle.phase === 'countdown') {
        const seconds = Math.ceil((battle.until - now) / TICK_RATE);
        if (seconds > 0) this.countdown(battle, seconds);
        else {
          battle.phase = 'active';
          for (const team of battle.teams) this.report(battle, team, 'active');
        }
      }
    }
  }

  private countdown(battle: PartyBattle, seconds: number): void {
    if (battle.seconds === seconds) return;
    battle.seconds = seconds;
    for (const team of battle.teams) this.report(battle, team, 'countdown');
  }

  defeat(player: WorldPlayer): void {
    const battle = this.enrolled.get(player.userId);
    if (!battle || battle.defeated.has(player)) return;
    const team = this.teamOf(battle, player);
    if (!team) return;
    if (battle.phase !== 'active') return this.finish(battle, 'cancelled');
    battle.defeated.add(player);
    if (team.members.every((member) => battle.defeated.has(member))) {
      this.finish(battle, 'won', this.rival(battle, team));
    } else {
      this.report(battle, team, 'active');
    }
  }

  private cancel(battle: PartyBattle, forfeiting: Party): void {
    const team = battle.teams.find((side) => side.party === forfeiting);
    this.finish(battle, 'cancelled', battle.phase === 'active' && team ? this.rival(battle, team) : undefined);
  }

  private rival(battle: PartyBattle, team: BattleTeam): BattleTeam {
    return battle.teams[0] === team ? battle.teams[1] : battle.teams[0];
  }

  private finish(battle: PartyBattle, phase: PartyBattlePhase, winner?: BattleTeam): void {
    for (const team of battle.teams) {
      this.battles.delete(team.party);
      for (const member of team.members) this.enrolled.delete(member.userId);
      this.report(battle, team, winner ? (team === winner ? 'won' : 'lost') : phase);
    }
  }

  private report(battle: PartyBattle, team: BattleTeam, phase: PartyBattlePhase): void {
    const opponent = this.rival(battle, team).leaderName;
    const eliminated = team.members.filter((member) => battle.defeated.has(member)).map(({ id }) => id);
    for (const player of team.members) {
      if (!player.gone) this.hooks.send(player, {
        t: 'partyBattle', id: battle.id, opponent, size: team.members.length, eliminated,
        phase: phase === 'active' && battle.defeated.has(player) ? 'eliminated' : phase,
        ...(phase === 'countdown' ? { seconds: battle.seconds } : {}),
      });
    }
  }
}
