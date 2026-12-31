export const RULES_VERSION = 'zilch-local-upgrade-final-bank-v3';

/** A final turn may not bank a total that cannot beat already fixed scores. */
export function finalRoundBankEligibility(players, current, ender, turnPoints) {
  if (ender != null && (!Array.isArray(players) || !Number.isInteger(current) || !Number.isInteger(ender) ||
    current < 0 || current >= players.length || ender < 0 || ender >= players.length)) throw Error('Invalid final-round bank state');
  // An eliminated ender never reaches the existing end-of-round condition.
  if (ender == null || current === ender || players[ender]?.eliminated) return { allowed: true };
  const future = new Set();
  for (let seat = (current + 1) % players.length; seat !== ender; seat = (seat + 1) % players.length) {
    future.add(seat);
  }
  // Players still to act can lose points or be eliminated, so their current
  // score alone cannot make banking a certain loss. Completed turns are fixed.
  let leader = null;
  for (let seat = 0; seat < players.length; seat++) {
    const player = players[seat];
    if (seat === current || future.has(seat) || player.eliminated) continue;
    if (leader === null || player.score > players[leader].score ||
      (player.score === players[leader].score && (seat === ender || (leader !== ender && seat > leader)))) leader = seat;
  }
  if (leader === null) return { allowed: true };
  const total = players[current].score + turnPoints, scoreToBeat = players[leader].score;
  const tieWins = leader !== ender && current > leader;
  return { allowed: total > scoreToBeat || (total === scoreToBeat && tieWins), total, scoreToBeat, tieWins };
}
