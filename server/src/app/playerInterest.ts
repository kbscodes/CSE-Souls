/** Uniform spatial hash: rebuild once per tick, query only cells touching a viewer's radius. */
export const PLAYER_ENTER_RADIUS = 100;
export const PLAYER_LEAVE_RADIUS = 120;
const CELL_SIZE = 64;

export interface SpatialPlayer { id: number; state: { x: number; z: number } }

export class PlayerInterest<T extends SpatialPlayer> {
  private cells = new Map<string, T[]>();

  rebuild(players: readonly T[]): void {
    this.cells.clear();
    for (const player of players) {
      const key = `${Math.floor(player.state.x / CELL_SIZE)},${Math.floor(player.state.z / CELL_SIZE)}`;
      const cell = this.cells.get(key);
      if (cell) cell.push(player);
      else this.cells.set(key, [player]);
    }
  }

  nearby(viewer: T, previous: ReadonlyMap<number, T>): T[] {
    const { x, z } = viewer.state;
    const result: T[] = [viewer];
    for (let cx = Math.floor((x - PLAYER_LEAVE_RADIUS) / CELL_SIZE); cx <= Math.floor((x + PLAYER_LEAVE_RADIUS) / CELL_SIZE); cx++) {
      for (let cz = Math.floor((z - PLAYER_LEAVE_RADIUS) / CELL_SIZE); cz <= Math.floor((z + PLAYER_LEAVE_RADIUS) / CELL_SIZE); cz++) {
        for (const player of this.cells.get(`${cx},${cz}`) ?? []) {
          if (player.id === viewer.id) continue;
          const radius = previous.has(player.id) ? PLAYER_LEAVE_RADIUS : PLAYER_ENTER_RADIUS;
          const dx = player.state.x - x, dz = player.state.z - z;
          if (dx * dx + dz * dz <= radius * radius) result.push(player);
        }
      }
    }
    return result;
  }
}
