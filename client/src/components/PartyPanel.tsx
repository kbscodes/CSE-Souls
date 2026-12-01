import { useState } from 'react';
import { PARTY_MAX_MEMBERS } from '../../../shared/party';
import type { PartyAction, PartyBattleStatus, PartyListing, PartyMember, PartyState } from '../../../shared/party';
import type { PartyVitals } from '../game/GameClient';

export function partyBattleOpen(battle: PartyBattleStatus | null): boolean {
  return battle?.phase === 'incoming' || battle?.phase === 'outgoing' || battle?.phase === 'countdown' ||
    battle?.phase === 'active' || battle?.phase === 'eliminated';
}

function battleText(battle: PartyBattleStatus): string {
  const match = `${battle.size}v${battle.size}`;
  switch (battle.phase) {
    case 'incoming': return `${battle.opponent}'s party challenged you to ${match}.`;
    case 'outgoing': return `Waiting for ${battle.opponent}'s party to answer.`;
    case 'countdown': return `${match} starts in ${battle.seconds}`;
    case 'active': return `${match} against ${battle.opponent}'s party`;
    case 'eliminated': return 'You were eliminated. Your party is still fighting.';
    case 'won': return `Victory against ${battle.opponent}'s party.`;
    case 'lost': return `Defeat against ${battle.opponent}'s party.`;
    case 'declined': return 'Party challenge declined.';
    case 'cancelled': return 'Party battle cancelled.';
    case 'expired': return 'Party challenge expired.';
  }
}

type PartyPanelState = {
  state: PartyState | null;
  battle: PartyBattleStatus | null;
};

export function PartyHud({ state, battle, vitals, showActivity }: PartyPanelState & {
  vitals: readonly PartyVitals[];
  showActivity: boolean;
}) {
  const party = state?.party;
  const invite = state?.invite;
  if (!party && (!showActivity || (!invite && !battle))) return null;
  return (
    <aside className="game__party-hud" aria-label="Party status">
      {party && (
        <ul>
          {party.members.map(({ id, username }) => {
            const snapshot = vitals.find((entry) => entry.id === id);
            const eliminated = partyBattleOpen(battle) && battle?.eliminated.includes(id);
            const percent = snapshot ? Math.max(0, Math.min(100, 100 * snapshot.health / snapshot.maxHealth)) : 0;
            return (
              <li key={id} className={eliminated ? 'game__party-eliminated' : undefined}>
                <span>{username}{id === party.leader && ' (Leader)'}{eliminated && ' · Eliminated'}</span>
                <div className="game__party-health" role="progressbar" aria-label={`${username} health`}
                  aria-valuenow={snapshot ? Math.round(percent) : undefined}>
                  <span style={{ width: `${percent}%` }} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {showActivity && invite && <p role="status">{invite.leader} invited you to a party. Pause to respond.</p>}
      {showActivity && battle && (
        <p role="status" className={battle.phase === 'countdown' ? 'game__party-countdown' : undefined}>
          {battleText(battle)}
        </p>
      )}
    </aside>
  );
}

function PartyPicker({ label, placeholder, button, options, onPick }: {
  label: string;
  placeholder: string;
  button: string;
  options: { id: number; name: string }[];
  onPick: (id: number) => void;
}) {
  const [picked, setPicked] = useState(0);
  if (!options.length) return null;
  const selection = options.some(({ id }) => id === picked) ? picked : 0;
  return (
    <div className="game__menu-buttons">
      <select className="btn btn--small" aria-label={label} value={selection} onChange={(event) => setPicked(Number(event.target.value))}>
        <option value={0}>{placeholder}</option>
        {options.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select>
      <button type="button" className="btn btn--small" disabled={!selection} onClick={() => onPick(selection)}>{button}</button>
    </div>
  );
}

export function PartyMenu({ state, battle, parties, online, myId, soloBusy, send }: PartyPanelState & {
  parties: readonly PartyListing[];
  online: readonly PartyMember[];
  myId: number | undefined;
  soloBusy: boolean;
  send: (action: PartyAction) => void;
}) {
  const party = state?.party;
  const invite = state?.invite;
  const leader = !!party && myId === party.leader;
  const busy = partyBattleOpen(battle);
  const rivals = leader && !busy && !soloBusy && party.members.length >= 2
    ? parties.filter(({ id, size }) => id !== party.id && size === party.members.length)
    : [];
  return (
    <section className="game__party-menu" aria-label="Party">
      <h2>Party</h2>
      {invite && (
        <>
          <p role="status">{invite.leader} invited you to a party.</p>
          <div className="game__menu-buttons">
            <button type="button" className="btn btn--small" onClick={() => send({ t: 'party', action: 'inviteReply', id: invite.id, accept: true })}>
              Accept Invite
            </button>
            <button type="button" className="btn btn--small" onClick={() => send({ t: 'party', action: 'inviteReply', id: invite.id, accept: false })}>
              Decline Invite
            </button>
          </div>
        </>
      )}
      {!party && !busy && (
        <button type="button" className="btn btn--small" onClick={() => send({ t: 'party', action: 'create' })}>Create Party</button>
      )}
      {party && (
        <>
          <ul>
            {party.members.map(({ id, username }) => (
              <li key={id}>
                <span>{username}{id === party.leader && ' (Leader)'}</span>
                {leader && id !== myId && !busy && (
                  <button type="button" className="btn btn--small" aria-label={`Remove ${username}`}
                    onClick={() => send({ t: 'party', action: 'kick', id })}>Remove</button>
                )}
              </li>
            ))}
          </ul>
          {leader && !busy && party.members.length < PARTY_MAX_MEMBERS && (
            <PartyPicker label="Player to invite" placeholder="Choose a player" button="Invite"
              options={online.filter(({ id }) => !party.members.some((member) => member.id === id)).map(({ id, username }) => ({ id, name: username }))}
              onPick={(id) => send({ t: 'party', action: 'invite', id })} />
          )}
          <div className="game__menu-buttons">
            <button type="button" className="btn btn--small" onClick={() => send({ t: 'party', action: 'leave' })}>
              {battle?.phase === 'active' ? 'Leave & Forfeit' : 'Leave Party'}
            </button>
            {leader && <button type="button" className="btn btn--small" onClick={() => send({ t: 'party', action: 'disband' })}>Disband Party</button>}
          </div>
        </>
      )}
      {battle && <p role="status">{battleText(battle)}</p>}
      {leader && battle?.phase === 'incoming' && (
        <div className="game__menu-buttons">
          <button type="button" className="btn btn--small" onClick={() => send({ t: 'party', action: 'battleReply', id: battle.id, accept: true })}>
            Accept Battle
          </button>
          <button type="button" className="btn btn--small" onClick={() => send({ t: 'party', action: 'battleReply', id: battle.id, accept: false })}>
            Decline Battle
          </button>
        </div>
      )}
      {leader && battle && busy && battle.phase !== 'incoming' && (
        <button type="button" className="btn btn--small" onClick={() => send({ t: 'party', action: 'battleCancel', id: battle.id })}>
          {battle.phase === 'active' || battle.phase === 'eliminated' ? 'Forfeit Battle' : 'Cancel Battle'}
        </button>
      )}
      <PartyPicker label="Opposing party" placeholder="Choose a party" button="Challenge Party"
        options={rivals.map(({ id, leader: name, size }) => ({ id, name: `${name} (${size}v${size})` }))}
        onPick={(id) => send({ t: 'party', action: 'challenge', id })} />
    </section>
  );
}
