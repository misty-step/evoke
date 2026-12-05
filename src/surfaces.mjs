import registry from '../config/surfaces.json' with { type: 'json' };

export const SURFACES = registry.surfaces;
export const SURFACE_IDS = new Set(SURFACES.map(({ id }) => id));
export const EXIT = Object.freeze({ PASS: 0, OPEN_RED: 2, BLIND_CREDENTIAL: 3, RUNNER_ERROR: 4 });

export function overallStatus(results) {
  return ['OPEN_RED', 'BLIND_CREDENTIAL', 'RUNNER_ERROR', 'UNCONFIRMED']
    .find((status) => results.some((result) => result.status === status)) ?? 'PASS';
}
