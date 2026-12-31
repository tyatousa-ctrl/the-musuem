import { LOOP_CHECKPOINTS, LOOP_LENGTH, type Spawn } from '@museum/shared';
import type { PlayerT } from '../../state/schema.js';
import type { ModeContext, RoundResult, ServerMode } from '../types.js';

/**
 * Loop Race: everyone on a Citi Bike at a start line on the East Drive behind
 * the Met, once round the 6.1-mile loop counter-clockwise (uptown on the East
 * Drive, as riders go). Checkpoints every 400 m must be passed in order; your
 * progress is your score (checkpoints passed). First across the line wins; the
 * round ends when everyone has finished, or at the time limit.
 */
const RADIUS = 22;        // m: drive width plus the divided sections
const LAPS = 1;
const TIME_LIMIT_SEC = 45 * 60;

interface Progress { passed: number; finishedAt: number }

export function createRaceMode(): ServerMode {
  const N = LOOP_CHECKPOINTS.length;
  const progress = new Map<string, Progress>();
  let startAt = 0;
  let over: RoundResult | null = null;
  let finishers: { id: string; name: string; ms: number }[] = [];

  /** Staggered grid behind the start line, two abreast. */
  const gridSpawn = (i: number): Spawn & { yaw: number } => {
    const [x0, z0] = LOOP_CHECKPOINTS[0];
    const [x1, z1] = LOOP_CHECKPOINTS[1];
    const dx = x1 - x0, dz = z1 - z0, len = Math.hypot(dx, dz) || 1;
    const fx = dx / len, fz = dz / len;
    const back = 6 + Math.floor(i / 2) * 4, side = (i % 2 ? 1.6 : -1.6);
    const x = x0 - fx * back - fz * side, z = z0 - fz * back + fx * side;
    const yaw = Math.atan2(-fx, -fz);
    return { id: `raceGrid${i}`, pos: [x, 20, z], yaw };
  };

  const start = (ctx: ModeContext, p: PlayerT, i: number) => {
    const s = gridSpawn(i);
    ctx.teleport(p, s, { fade: true });
    ctx.systems.bikes.giveRaceBike(p, 'classic', s.pos[0], s.pos[2], s.yaw);
    progress.set(p.id, { passed: 0, finishedAt: 0 });
    p.score = 0;
  };

  const fmt = (ms: number) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  return {
    id: 'loopRace',
    minPlayers: 1,
    maxPlayers: 4,
    joinPolicy: 'immediate',
    timeLimitSec: () => TIME_LIMIT_SEC,
    onEnter(ctx) {
      over = null; startAt = 0; finishers = []; progress.clear();
      ctx.systems.teams.clear();
      ctx.players().forEach((p, i) => start(ctx, p, i));
      ctx.announce(`Loop Race: ${(LOOP_LENGTH / 1609.34).toFixed(1)} miles round Central Park. Follow the gates; pedal on GO.`, 'info');
    },
    onPlayerJoin(ctx, p) { start(ctx, p, ctx.players().length - 1); },
    onPlayerLeave(_ctx, p) { progress.delete(p.id); },
    tick(ctx) {
      if (ctx.state.phase !== 'playing') return;
      const now = ctx.now();
      if (!startAt) startAt = now;
      for (const p of ctx.players()) {
        const pr = progress.get(p.id);
        if (!pr || pr.finishedAt) continue;
        const next = (pr.passed + 1) % N;
        const [cx, cz] = LOOP_CHECKPOINTS[next];
        if (Math.hypot(p.head.px - cx, p.head.pz - cz) > RADIUS) continue;
        pr.passed++;
        p.score = pr.passed;
        if (pr.passed >= N * LAPS) {
          pr.finishedAt = now;
          finishers.push({ id: p.id, name: p.name, ms: now - startAt });
          const place = finishers.length;
          ctx.announce(`${p.name} finishes ${place === 1 ? 'first' : `#${place}`} in ${fmt(now - startAt)}!`, place === 1 ? 'good' : 'info');
        }
      }
      const racers = ctx.players().filter((p) => progress.has(p.id));
      if (racers.length && racers.every((p) => progress.get(p.id)!.finishedAt)) {
        over = { summary: finishers.map((f, i) => `${i + 1}. ${f.name} ${fmt(f.ms)}`).join(' · '), winner: finishers[0]?.id };
      }
    },
    onTimeUp(ctx) {
      const unfinished = ctx.players().filter((p) => progress.has(p.id) && !progress.get(p.id)!.finishedAt)
        .sort((a, b) => progress.get(b.id)!.passed - progress.get(a.id)!.passed)
        .map((p) => `${p.name} (${((progress.get(p.id)!.passed * LOOP_LENGTH) / N / 1609.34).toFixed(1)} mi)`);
      over = { summary: [...finishers.map((f, i) => `${i + 1}. ${f.name} ${fmt(f.ms)}`), ...unfinished].join(' · ') || 'Time!', winner: finishers[0]?.id };
    },
    isRoundOver: () => over,
    onExit(ctx) { ctx.systems.bikes.removeRaceBikes(); progress.clear(); over = null; },
    spawnFor: (_ctx, p) => gridSpawn(Math.abs([...p.id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 0)) % 4),
  };
}
